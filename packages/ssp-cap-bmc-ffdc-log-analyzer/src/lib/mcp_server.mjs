/**
 * SSP Zero-Dependency Stdio JSON-RPC 2.0 MCP Server
 * Supports both standard MCP newline-delimited JSON-RPC and Content-Length framed JSON-RPC.
 * Strictly binds --data <dir> tenant sandbox into every tool invocation.
 */
import { createTenantSandbox, SandboxError } from './sandbox.mjs';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export function startMcpServer({ serviceId, version, dataDir, tools, pythonBin = null }) {
  if (!serviceId || !version) {
    throw new Error('startMcpServer requires serviceId and version.');
  }
  const sandbox = createTenantSandbox(dataDir);
  const toolMap = new Map();
  for (const t of tools) {
    toolMap.set(t.name, t);
  }

  let framingMode = 'ndjson'; // Switches to 'lsp' automatically if Content-Length header is seen

  function writeMessage(payload) {
    const json = JSON.stringify(payload);
    if (framingMode === 'lsp') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data = undefined) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    writeMessage({ jsonrpc: '2.0', id: id ?? null, error });
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'id')) {
        sendError(msg.id, -32600, 'Invalid JSON-RPC 2.0 request');
      }
      return;
    }

    const { id, method, params } = msg;
    const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id');

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'initialize') {
      if (!isNotification) {
        sendResult(id, {
          protocolVersion: (params && typeof params.protocolVersion === 'string')
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: serviceId,
            version,
          },
        });
      }
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) {
        sendResult(id, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema || { type: 'object', properties: {} },
          })),
        });
      }
      return;
    }

    if (method === 'tools/call') {
      if (isNotification) return;
      const toolName = params?.name;
      const args = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {};
      const tool = toolMap.get(toolName);
      if (!tool) {
        sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
        return;
      }
      try {
        const result = await tool.handler(args, {
          dataDir: sandbox.root,
          sandbox,
          pythonBin,
        });
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
          structuredContent: typeof result === 'object' && result !== null ? result : { value: result },
          isError: false,
        });
      } catch (err) {
        const code = err instanceof SandboxError ? err.code : (err?.code || 'E_TOOL_EXECUTION');
        const message = err instanceof Error ? err.message : String(err);
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: { code, message } }),
            },
          ],
          structuredContent: { error: { code, message } },
          isError: true,
        });
      }
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  let buffer = Buffer.alloc(0);
  let chain = Promise.resolve();

  function enqueue(rawJson) {
    chain = chain.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        sendError(null, -32700, 'Parse error');
        return;
      }
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          await handleMessage(item);
        }
      } else {
        await handleMessage(parsed);
      }
    }).catch((err) => {
      process.stderr.write(`[mcp_server] internal error: ${err?.stack || err}\n`);
    });
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Skip leading CR/LF whitespace
      while (buffer.length > 0 && (buffer[0] === 0x0a || buffer[0] === 0x0d)) {
        buffer = buffer.subarray(1);
      }
      if (buffer.length === 0) break;

      // Detect LSP Content-Length header framing
      const headStr = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^Content-Length:/i.test(headStr)) {
        framingMode = 'lsp';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx < 0) break;
        const headerBlock = buffer.subarray(0, sepIdx).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerBlock);
        if (!m) {
          sendError(null, -32700, 'Malformed Content-Length header');
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const contentLen = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + contentLen) break;
        const body = buffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLen);
        enqueue(body);
        continue;
      }

      // Standard newline-delimited JSON-RPC
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx < 0) break;
      const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line.length > 0) {
        enqueue(line);
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });

  process.stdin.on('end', () => {
    const trailing = buffer.toString('utf8').trim();
    if (trailing.length > 0 && !/^Content-Length:/i.test(trailing)) {
      enqueue(trailing);
    }
    chain.finally(() => {
      process.exit(0);
    });
  });

  process.stdin.resume();
}
