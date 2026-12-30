/** One bounded RESP2 command at a time on an owned TCP/TLS connection. */
import { createConnection, isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { MAX_REDIS_WRITE_BYTES } from "../domain.js";
import { encodeCommand, RedisFrameError, RedisReplyError, RespDecoder } from "./resp.js";
import { runRedisReplace, runRedisSample } from "./redis-write-transaction.js";
const READ_COMMANDS = new Set(['PING', 'TTL', 'GET', 'DBSIZE', 'CONFIG', 'INFO', 'MEMORY', 'SLOWLOG', 'XINFO', 'CLIENT', 'SELECT', 'SCAN', 'TYPE', 'PTTL', 'STRLEN', 'GETRANGE', 'HLEN', 'HSCAN', 'HGET', 'LLEN', 'LRANGE', 'SCARD', 'SSCAN', 'SISMEMBER', 'ZCARD', 'ZRANGE', 'ZSCAN', 'ZSCORE', 'XLEN', 'XRANGE', 'XREVRANGE', 'GEOPOS', 'GEODIST', 'JSON.GET', 'TS.RANGE']);
const CONNECT_TIMEOUT = 8000;
const READ_TIMEOUT = 10000;
const MAX_QUEUE = 16;
export class RedisTransportError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
export class RedisTransport {
    socket;
    tls;
    failure = null;
    active = null;
    failures = new Set();
    pending = Promise.resolve();
    queued = 0;
    constructor(settings) {
        this.tls = settings.tls !== null;
        const address = { host: settings.host, port: settings.port };
        this.socket = settings.tls === null ? createConnection(address) : connectTls({
            ...address, rejectUnauthorized: true,
            ...(isIP(settings.host) === 0 ? { servername: settings.host } : {}),
            ...(settings.tls.caPem === '' ? {} : { ca: settings.tls.caPem }),
        });
        this.socket.setNoDelay(true);
        this.socket.setKeepAlive(true, 5000);
        this.socket.on('error', (error) => { this.fail(error); });
        this.socket.on('close', () => { this.fail(new RedisTransportError('network')); });
        this.socket.on('data', (chunk) => {
            const active = this.active;
            if (active === null) {
                this.fail(new RedisFrameError('protocol'));
                return;
            }
            try {
                const result = active.decoder.write(chunk);
                if (!result.done)
                    return;
                if (result.value instanceof RedisReplyError)
                    active.reject(result.value);
                else
                    active.resolve(result.value);
            }
            catch (error) {
                this.fail(error instanceof Error ? error : new RedisFrameError('protocol'));
            }
        });
    }
    static async open(settings, signal) {
        if (signal.aborted)
            throw new RedisTransportError('cancelled');
        const deadline = Date.now() + CONNECT_TIMEOUT;
        const transport = new RedisTransport(settings);
        try {
            await transport.ready(deadline, signal);
            if (settings.username !== '' || settings.password !== '') {
                const auth = settings.username === '' ? ['AUTH', settings.password] : ['AUTH', settings.username, settings.password];
                let reply;
                try {
                    reply = await transport.request(auth, signal, deadline, () => undefined);
                }
                catch (error) {
                    // Redis 5 reports these generic ERR strings specifically for AUTH.
                    // Interpret them only here, never in errors that may echo Key names.
                    if (error instanceof RedisReplyError && /^(?:ERR invalid password|ERR Client sent AUTH, but no password is set)\.?$/u.test(error.message))
                        throw new RedisTransportError('auth');
                    throw error;
                }
                if (reply !== 'OK')
                    throw new RedisFrameError('protocol');
            }
            if (await transport.request(['PING'], signal, deadline, () => undefined) !== 'PONG')
                throw new RedisFrameError('protocol');
            if (signal.aborted)
                throw new RedisTransportError('cancelled');
            if (transport.failure !== null)
                throw transport.failure;
            return transport;
        }
        catch (error) {
            transport.close();
            throw error;
        }
    }
    ready(deadline, signal) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const event = this.tls ? 'secureConnect' : 'connect';
            const finish = (error) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                this.socket.off(event, connected);
                this.socket.off('error', failed);
                this.socket.off('close', closed);
                signal.removeEventListener('abort', cancelled);
                if (error === null)
                    resolve();
                else
                    reject(error);
            };
            const connected = () => { finish(null); };
            const failed = (error) => { finish(error); };
            const closed = () => { finish(this.failure ?? new RedisTransportError('network')); };
            const cancelled = () => { finish(new RedisTransportError('cancelled')); };
            const timer = setTimeout(() => { finish(new RedisTransportError('timeout')); }, Math.max(0, deadline - Date.now()));
            timer.unref();
            this.socket.once(event, connected);
            this.socket.once('error', failed);
            this.socket.once('close', closed);
            signal.addEventListener('abort', cancelled, { once: true });
            if (signal.aborted)
                cancelled();
        });
    }
    fail(error, notify = true) {
        if (this.failure !== null)
            return;
        this.failure = error;
        this.active?.reject(error);
        this.socket.destroy();
        if (notify)
            for (const listener of this.failures)
                listener(error);
    }
    close() { this.fail(new RedisTransportError('cancelled'), false); }
    onFailure(listener) {
        this.failures.add(listener);
        const failure = this.failure;
        if (failure !== null)
            queueMicrotask(() => { if (this.failures.has(listener))
                listener(failure); });
        return () => { this.failures.delete(listener); };
    }
    execute(command, arguments_, signal, beforeDispatch, deadline = Date.now() + READ_TIMEOUT) {
        // Only an explicit finite time window and bounded raw sample count are allowed.
        if (command === 'TS.RANGE' && !(arguments_.length === 5 && Buffer.isBuffer(arguments_[0]) && typeof arguments_[1] === 'string' && typeof arguments_[2] === 'string' && /^(?:0|[1-9]\d{0,18})$/u.test(arguments_[1]) && /^(?:0|[1-9]\d{0,18})$/u.test(arguments_[2]) && BigInt(arguments_[1]) <= BigInt(arguments_[2]) && BigInt(arguments_[2]) <= 9223372036854775807n && arguments_[3] === 'COUNT' && typeof arguments_[4] === 'string' && /^(?:[1-9]\d?|10[01])$/u.test(arguments_[4])))
            return Promise.reject(new RedisFrameError('protocol'));
        // One explicit JSONPath only; reject formatting options and additional paths.
        if (command === 'JSON.GET' && !(arguments_.length === 2 && Buffer.isBuffer(arguments_[0]) && typeof arguments_[1] === 'string' && arguments_[1].startsWith('$') && Buffer.byteLength(arguments_[1]) <= 1024 && Buffer.from(arguments_[1], 'utf8').toString('utf8') === arguments_[1]))
            return Promise.reject(new RedisFrameError('protocol'));
        // CLIENT contains administrative subcommands: permit only its read-only LIST form.
        if (command === 'CLIENT' && !(arguments_.length === 1 && arguments_[0] === 'LIST'))
            return Promise.reject(new RedisFrameError('protocol'));
        // GEO reads accept only one member or one fixed member pair, never an open search.
        if (command === 'GEOPOS' && !(arguments_.length === 2 && arguments_.every(Buffer.isBuffer)))
            return Promise.reject(new RedisFrameError('protocol'));
        if (command === 'GEODIST' && !(arguments_.length === 4 && arguments_.slice(0, 3).every(Buffer.isBuffer) && typeof arguments_[3] === 'string' && ['m', 'km', 'ft', 'mi'].includes(arguments_[3])))
            return Promise.reject(new RedisFrameError('protocol'));
        if (!READ_COMMANDS.has(command) || (command === 'DBSIZE' && arguments_.length !== 0) || (command === 'CONFIG' && (arguments_.length !== 2 || arguments_[0] !== 'GET' || arguments_[1] !== 'databases')) || (command === 'INFO' && !(arguments_.length === 1 && typeof arguments_[0] === 'string' && ['keyspace', 'server', 'memory', 'clients', 'stats'].includes(arguments_[0]))) || (command === 'MEMORY' && !(arguments_.length === 4 && arguments_[0] === 'USAGE' && Buffer.isBuffer(arguments_[1]) && arguments_[2] === 'SAMPLES' && arguments_[3] === '5')) || (command === 'SLOWLOG' && !(arguments_.length === 2 && arguments_[0] === 'GET' && typeof arguments_[1] === 'string' && /^(?:[1-9]|10)$/u.test(arguments_[1]))) || (command === 'XINFO' && !(arguments_.length === 2 && arguments_[0] === 'GROUPS' && Buffer.isBuffer(arguments_[1]))))
            return Promise.reject(new RedisFrameError('protocol'));
        return this.request([command, ...arguments_], signal, Math.min(deadline, Date.now() + READ_TIMEOUT), beforeDispatch);
    }
    /** Queue a whole bounded operation, so later commands cannot interleave its frames. */
    enqueue(signal, deadline, run, awaitSettlement = false) {
        if (signal.aborted)
            return Promise.reject(new RedisTransportError('cancelled'));
        if (this.queued >= MAX_QUEUE)
            return Promise.reject(new RedisTransportError('busy'));
        this.queued++;
        let started = false;
        const operation = this.pending.then(() => {
            if (signal.aborted)
                throw new RedisTransportError('cancelled');
            if (Date.now() >= deadline)
                throw new RedisTransportError('timeout');
            if (this.failure !== null)
                throw this.failure;
            started = true;
            return run();
        }).finally(() => { this.queued--; });
        this.pending = operation.then(() => undefined, () => undefined);
        let abort = () => undefined;
        let timer;
        const interrupted = new Promise((_resolve, reject) => {
            abort = () => { if (!awaitSettlement || !started)
                reject(new RedisTransportError('cancelled')); };
            signal.addEventListener('abort', abort, { once: true });
            timer = setTimeout(() => { if (!awaitSettlement || !started)
                reject(new RedisTransportError('timeout')); }, Math.max(0, deadline - Date.now()));
            timer.unref();
            if (signal.aborted)
                abort();
        });
        return Promise.race([operation, interrupted]).finally(() => {
            signal.removeEventListener('abort', abort);
            if (timer !== undefined)
                clearTimeout(timer);
        });
    }
    /** Send one frame inside the owned queue slot; a stalled reply closes the socket. */
    frame(encoded, deadline, beforeDispatch) {
        if (Date.now() >= deadline)
            return Promise.reject(new RedisTransportError('timeout'));
        if (this.failure !== null)
            return Promise.reject(this.failure);
        beforeDispatch();
        return new Promise((resolve, reject) => {
            let timer;
            const finish = () => { if (timer !== undefined)
                clearTimeout(timer); if (this.active === active)
                this.active = null; };
            const active = {
                decoder: new RespDecoder(),
                resolve: value => { finish(); resolve(value); },
                reject: error => { finish(); reject(error); },
            };
            this.active = active;
            timer = setTimeout(() => { this.fail(new RedisTransportError('timeout')); }, Math.max(0, deadline - Date.now()));
            timer.unref();
            this.socket.write(encoded, error => { if (error !== null && error !== undefined)
                this.fail(error); });
        });
    }
    /** A cancelled caller returns promptly, while the queue drains its active frame. */
    request(arguments_, signal, deadline, beforeDispatch) {
        if (signal.aborted)
            return Promise.reject(new RedisTransportError('cancelled'));
        if (this.queued >= MAX_QUEUE)
            return Promise.reject(new RedisTransportError('busy'));
        // Snapshot the arguments before waiting, so queued mutable buffers cannot change.
        const encoded = encodeCommand(arguments_);
        return this.enqueue(signal, deadline, () => this.frame(encoded, deadline, beforeDispatch));
    }
    /** Preview keeps WATCH and its read-only validation in the same queue slot. */
    sampleExisting(request, signal, guard) {
        if (!Buffer.isBuffer(request.key) || request.key.length > MAX_REDIS_WRITE_BYTES || (request.type === 'hash' && (!Buffer.isBuffer(request.field) || request.field.length > MAX_REDIS_WRITE_BYTES)) || (request.type !== 'string' && request.type !== 'hash'))
            return Promise.reject(new RedisFrameError('protocol'));
        const snapshot = request.type === 'string' ? { type: 'string', key: Buffer.from(request.key) } : { type: 'hash', key: Buffer.from(request.key), field: Buffer.from(request.field) };
        const deadline = Date.now() + READ_TIMEOUT;
        return this.enqueue(signal, deadline, () => runRedisSample(snapshot, (args, beforeDispatch) => this.frame(encodeCommand(args), deadline, beforeDispatch), () => this.fail(new RedisTransportError('network')), signal, guard));
    }
    /** One Host-owned transaction occupies the queue until cleanup or readback settles. */
    async replaceExisting(request, signal, guard, submitted, readback) {
        if (!Buffer.isBuffer(request.key) || !Buffer.isBuffer(request.before) || !Buffer.isBuffer(request.after)
            || request.key.length > MAX_REDIS_WRITE_BYTES || request.before.length > MAX_REDIS_WRITE_BYTES || request.after.length > MAX_REDIS_WRITE_BYTES
            || (request.type === 'hash' && (!Buffer.isBuffer(request.field) || request.field.length > MAX_REDIS_WRITE_BYTES))
            || (request.type !== 'string' && request.type !== 'hash'))
            return 'not-executed';
        const snapshot = request.type === 'string'
            ? { type: 'string', key: Buffer.from(request.key), before: Buffer.from(request.before), after: Buffer.from(request.after) }
            : { type: 'hash', key: Buffer.from(request.key), field: Buffer.from(request.field), before: Buffer.from(request.before), after: Buffer.from(request.after) };
        const deadline = Date.now() + READ_TIMEOUT;
        let wasSubmitted = false;
        try {
            return await this.enqueue(signal, deadline, () => runRedisReplace(snapshot, (args, beforeDispatch) => this.frame(encodeCommand(args), deadline, beforeDispatch), () => this.fail(new RedisTransportError('network')), signal, guard, () => { submitted(); wasSubmitted = true; }, readback), true);
        }
        catch {
            return wasSubmitted ? 'unknown' : 'not-executed';
        }
    }
}
