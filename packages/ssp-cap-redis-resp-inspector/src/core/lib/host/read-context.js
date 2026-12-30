import { connectionErrorCode } from "./connection-service.js";
import { RedisFrameError } from "./resp.js";
/** One operation owns one absolute deadline across metadata and value commands. */
export class RedisReadContext {
    connections;
    sessionId;
    target;
    caller;
    validate;
    timeout = new AbortController();
    deadline = Date.now() + 10000;
    timer = setTimeout(() => this.timeout.abort(), 10000);
    signal;
    constructor(connections, sessionId, target, caller, validate = () => undefined) {
        this.connections = connections;
        this.sessionId = sessionId;
        this.target = target;
        this.caller = caller;
        this.validate = validate;
        this.timer.unref();
        this.signal = AbortSignal.any([caller, this.timeout.signal]);
    }
    command(command, arguments_) {
        return this.connections.read(this.sessionId, this.target, command, arguments_, this.signal, this.validate, this.deadline);
    }
    async type(key) {
        const reply = await this.command('TYPE', [key]);
        if (typeof reply !== 'string' || !/^[\w-]{1,128}$/u.test(reply))
            throw new RedisFrameError('protocol');
        return reply;
    }
    async integer(command, args, minimum = 0n) {
        const reply = await this.command(command, args);
        if (typeof reply !== 'bigint' || reply < minimum)
            throw new RedisFrameError('protocol');
        return reply;
    }
    ttl(key) { return this.integer('PTTL', [key], -2n); }
    error(error) { return this.caller.aborted ? 'cancelled' : this.timeout.signal.aborted ? 'timeout' : connectionErrorCode(error); }
    dispose() { clearTimeout(this.timer); }
}
