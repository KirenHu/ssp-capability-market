/**
 * SSP Service Adapter for ssp-cap-iot-mqtt-messaging-service
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrokerManager } from './core/lib/broker.js';
import { assertValidPublishTopic, ClientManager } from './core/lib/clients.js';
import { describePayload, RingLog } from './core/lib/log.js';
import { normalizeQos } from './core/lib/model.js';
import { Store } from './core/lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

const ALLOWED_SCHEMES = new Set(['mqtt:', 'mqtts:', 'ws:', 'wss:']);

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

export function assertValidBrokerUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim();
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    const err = new Error(`Invalid MQTT broker_url: ${s}`);
    err.code = 'E_INVALID_BROKER_URL';
    throw err;
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    const err = new Error(`Disallowed MQTT broker URL scheme "${parsed.protocol}"; only mqtt://, mqtts://, ws://, wss:// are permitted.`);
    err.code = 'E_INVALID_BROKER_URL';
    throw err;
  }
  if (!parsed.hostname) {
    const err = new Error('MQTT broker_url must specify a hostname.');
    err.code = 'E_INVALID_BROKER_URL';
    throw err;
  }
  return parsed.toString();
}

function redactSecret(msg, secret) {
  const text = String(msg ?? '');
  if (!secret || secret.length < 3) return text;
  return text.split(secret).join('[REDACTED]');
}

async function waitConnected(clients, profileId, timeoutMs, password) {
  await clients.connect(profileId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const conn = clients.connections.get(profileId);
    if (!conn) {
      throw new Error('MQTT connection closed unexpectedly');
    }
    if (conn.status === 'connected') return conn;
    if (conn.status === 'error') {
      const err = new Error(redactSecret(conn.error || 'MQTT connection failed', password));
      err.code = /not authorized|bad user name|password|connack/i.test(err.message) ? 'E_MQTT_AUTH_FAILED' : 'E_MQTT_CONNECT_FAILED';
      throw err;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const err = new Error(`MQTT connect timed out after ${timeoutMs}ms`);
  err.code = 'E_MQTT_TIMEOUT';
  throw err;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('mqtt_client_pubsub', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};
      guardAnyPathArgs(input, sandbox);

      const action = input.action || 'list_profiles';
      const relStoreDir = typeof input.store_dir === 'string' && input.store_dir.trim() && input.store_dir.trim() !== '.'
        ? input.store_dir.trim()
        : 'mqtt';
      const storeDirAbs = sandbox.resolve(relStoreDir, { mustExist: false, allowRoot: true });
      const stateFile = path.join(storeDirAbs, 'connections.json');

      const store = new Store(stateFile);
      await store.ready;
      const messages = new RingLog(200);
      const events = new RingLog(200);
      const clients = new ClientManager({ store, messages });

      try {
        if (action === 'list_profiles') {
          return {
            ok: true,
            action: 'list_profiles',
            data: {
              state_file: sandbox.toRelative(stateFile),
              profiles: clients.list(),
              supported_schemes: [...ALLOWED_SCHEMES],
            },
            prompt_injection_flags: [],
          };
        }

        if (action === 'save_profile') {
          const url = assertValidBrokerUrl(input.broker_url);
          const saved = await clients.save({
            name: input.profile_name || 'tenant-broker',
            url,
            username: input.username || '',
            password: input.password || '',
            reconnectPeriod: 0,
          });
          await store.flush();
          return {
            ok: true,
            action,
            data: {
              state_file: sandbox.toRelative(stateFile),
              profile: saved,
            },
            prompt_injection_flags: [],
          };
        }

        const timeoutMs = Math.max(500, Math.min(30000, Number(input.timeout_ms) || 5000));

        if (action === 'publish') {
          const url = assertValidBrokerUrl(input.broker_url);
          const topic = assertValidPublishTopic(input.topic);
          const qos = normalizeQos(input.qos ?? 1);
          const password = String(input.password || '');
          const saved = await clients.save({
            name: input.profile_name || 'ephemeral-pub',
            url,
            username: input.username || '',
            password,
            reconnectPeriod: 0,
            connectTimeout: timeoutMs,
          });
          try {
            await waitConnected(clients, saved.id, timeoutMs, password);
            const res = await clients.publish({
              id: saved.id,
              topic,
              payload: input.payload ?? '',
              encoding: input.encoding || 'utf8',
              qos,
              retain: input.retain === true,
            });
            return {
              ok: true,
              action,
              data: res,
              prompt_injection_flags: [],
            };
          } catch (err) {
            if (err instanceof Error) err.message = redactSecret(err.message, password);
            throw err;
          } finally {
            clients.disconnect(saved.id);
          }
        }

        if (action === 'subscribe_once') {
          const url = assertValidBrokerUrl(input.broker_url);
          const topic = String(input.topic ?? '').trim();
          if (!topic || topic.includes('\0')) {
            const err = new Error('Invalid subscribe topic filter');
            err.code = 'E_INVALID_TOPIC';
            throw err;
          }
          const qos = normalizeQos(input.qos ?? 1);
          const password = String(input.password || '');
          const saved = await clients.save({
            name: input.profile_name || 'ephemeral-sub',
            url,
            username: input.username || '',
            password,
            reconnectPeriod: 0,
            connectTimeout: timeoutMs,
          });
          try {
            let resolveMsg;
            const msgPromise = new Promise((r) => { resolveMsg = r; });
            clients.onMessage = (entry) => {
              if (entry.direction === 'in') resolveMsg(entry);
            };
            await waitConnected(clients, saved.id, timeoutMs, password);
            await clients.subscribe({ id: saved.id, topic, qos });
            const received = await Promise.race([
              msgPromise,
              new Promise((r) => setTimeout(() => r(null), timeoutMs)),
            ]);
            const flags = [];
            if (received && received.encoding === 'utf8' && received.payload) {
              const scan = sandbox.sanitizeUntrustedText(received.payload, { field: 'mqtt.payload' });
              if (scan.flagged) flags.push(...scan.flags);
            }
            return {
              ok: received !== null,
              action,
              data: { received },
              prompt_injection_flags: flags,
            };
          } catch (err) {
            if (err instanceof Error) err.message = redactSecret(err.message, password);
            throw err;
          } finally {
            clients.disconnect(saved.id);
          }
        }

        if (action === 'broker_roundtrip_check') {
          const topic = assertValidPublishTopic(input.topic || 'ssp/health/ping');
          const qos = normalizeQos(input.qos ?? 1);
          const encoding = input.encoding || 'utf8';
          const payload = input.payload ?? '{"status":"ok"}';
          const broker = new BrokerManager({ store, messages, events });
          broker.saveSettings({
            host: '127.0.0.1',
            port: 0,
            allowAnonymous: !input.username,
            users: input.username ? [{ username: input.username, password: input.password || '' }] : [],
          });
          const started = await broker.start();
          const url = `mqtt://127.0.0.1:${started.boundPort}`;
          const password = String(input.password || '');
          const subProfile = await clients.save({ name: 'loop-sub', url, username: input.username || '', password, reconnectPeriod: 0 });
          const pubProfile = await clients.save({ name: 'loop-pub', url, username: input.username || '', password, reconnectPeriod: 0 });
          try {
            let resolveMsg;
            const msgPromise = new Promise((r) => { resolveMsg = r; });
            clients.onMessage = (entry) => {
              if (entry.direction === 'in' && entry.clientId === subProfile.id) resolveMsg(entry);
            };
            await waitConnected(clients, subProfile.id, timeoutMs, password);
            await clients.subscribe({ id: subProfile.id, topic, qos });
            await waitConnected(clients, pubProfile.id, timeoutMs, password);
            await clients.publish({ id: pubProfile.id, topic, payload, encoding, qos, retain: false });
            const received = await Promise.race([
              msgPromise,
              new Promise((_, rej) => setTimeout(() => rej(new Error('broker roundtrip timed out')), timeoutMs)),
            ]);
            const flags = [];
            if (received.encoding === 'utf8' && received.payload) {
              const scan = sandbox.sanitizeUntrustedText(received.payload, { field: 'mqtt.payload' });
              if (scan.flagged) flags.push(...scan.flags);
            }
            return {
              ok: true,
              action,
              data: {
                broker_port: started.boundPort,
                received,
                payload_description: describePayload(Buffer.from(payload, encoding === 'base64' ? 'base64' : 'utf8')),
              },
              prompt_injection_flags: flags,
            };
          } finally {
            clients.disconnect(pubProfile.id);
            clients.disconnect(subProfile.id);
            await broker.dispose();
          }
        }

        const err = new Error(`Unsupported action: ${action}`);
        err.code = 'E_INVALID_INPUT';
        throw err;
      } finally {
        clients.dispose();
        await store.dispose();
      }
    }),
  ];
}
