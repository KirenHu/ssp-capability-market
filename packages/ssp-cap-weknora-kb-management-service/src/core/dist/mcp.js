/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 server over NDJSON stdio,
 * reusing `WeknoraAdminClient` and `createTools` directly.
 */
import { createRequire } from 'node:module';
import { WeknoraAdminClient } from "./client.js";
import { resolveConfig } from "./config.js";
import { createTools, getToolAnnotations } from "./tools.js";
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const { version: packageVersion } = createRequire(import.meta.url)('../package.json');
function isResolvedConfig(value) {
    return ('tools' in value
        && value.tools !== undefined
        && typeof value.tools.listDocuments === 'boolean'
        && typeof value.allowPrivateImportUrls === 'boolean'
        && Array.isArray(value.allowedKnowledgeBaseIds)
        && typeof value.toolPrefix === 'string');
}
function isPlainRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
}
function rpcError(id, code, message, data) {
    return {
        jsonrpc: '2.0',
        id,
        error: data !== undefined ? { code, message, data } : { code, message },
    };
}
function requestKey(id) {
    return `${typeof id}:${String(id)}`;
}
export class McpServer {
    serverName;
    serverVersion;
    config;
    tools;
    toolMap;
    inFlight = new Map();
    constructor(options = {}) {
        const rawConfig = options.config ?? {};
        this.config = isResolvedConfig(rawConfig) ? rawConfig : resolveConfig(rawConfig);
        const client = options.client ?? new WeknoraAdminClient(this.config);
        this.serverName = options.serverName ?? 'ssp-weknora-admin';
        this.serverVersion = options.serverVersion ?? packageVersion;
        // Stdio has no operator approval channel. Markdown creation stays available.
        this.tools = createTools(client, {
            ...this.config,
            tools: { ...this.config.tools, deleteDocument: false, reparseDocument: false },
        });
        this.toolMap = new Map(this.tools.map(tool => [tool.name, tool]));
    }
    listToolDescriptors() {
        return this.tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
            annotations: getToolAnnotations(tool.name, this.config.toolPrefix),
        }));
    }
    async handleLine(rawLine) {
        let parsed;
        try {
            parsed = JSON.parse(rawLine);
        }
        catch {
            return rpcError(null, -32700, 'Parse error: invalid JSON');
        }
        if (!isPlainRecord(parsed) || parsed['jsonrpc'] !== '2.0' || typeof parsed['method'] !== 'string') {
            const id = isPlainRecord(parsed) && (typeof parsed['id'] === 'string' || typeof parsed['id'] === 'number')
                ? parsed['id']
                : null;
            return rpcError(id, -32600, 'Invalid Request');
        }
        const req = parsed;
        const hasId = req.id !== undefined && req.id !== null;
        if (!hasId) {
            this.handleNotification(req);
            return undefined;
        }
        const id = req.id;
        if (typeof id !== 'string' && typeof id !== 'number') {
            return rpcError(null, -32600, 'Invalid Request: id must be a string or number');
        }
        return this.handleRequest(id, req.method, req.params);
    }
    handleNotification(req) {
        if (req.method === 'notifications/cancelled' && isPlainRecord(req.params)) {
            const targetId = req.params['requestId'];
            if (typeof targetId === 'string' || typeof targetId === 'number') {
                const controller = this.inFlight.get(requestKey(targetId));
                controller?.abort(new Error('Request cancelled by client'));
            }
        }
    }
    async handleRequest(id, method, params) {
        switch (method) {
            case 'initialize': {
                const requested = isPlainRecord(params) && typeof params['protocolVersion'] === 'string'
                    ? params['protocolVersion']
                    : undefined;
                const protocolVersion = requested !== undefined
                    && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
                    ? requested
                    : DEFAULT_PROTOCOL_VERSION;
                return rpcResult(id, {
                    protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: {
                        name: this.serverName,
                        version: this.serverVersion,
                    },
                });
            }
            case 'ping':
                return rpcResult(id, {});
            case 'tools/list':
                return rpcResult(id, { tools: this.listToolDescriptors() });
            case 'tools/call':
                return this.handleToolCall(id, params);
            default:
                return rpcError(id, -32601, `Method not found: ${method}`);
        }
    }
    async handleToolCall(id, params) {
        if (!isPlainRecord(params) || typeof params['name'] !== 'string' || params['name'].trim() === '') {
            return rpcError(id, -32602, 'Invalid params: "name" must be a non-empty string');
        }
        const toolName = params['name'];
        const tool = this.toolMap.get(toolName);
        if (!tool) {
            return rpcError(id, -32602, `Unknown tool: ${toolName}`);
        }
        const args = params['arguments'] === undefined ? {} : params['arguments'];
        if (!isPlainRecord(args)) {
            return rpcError(id, -32602, 'Invalid params: "arguments" must be an object');
        }
        const key = requestKey(id);
        const controller = new AbortController();
        this.inFlight.set(key, controller);
        try {
            const value = await tool.execute(args, { signal: controller.signal });
            const content = tool.output.render(args, value);
            const result = {
                content,
                isError: false,
            };
            if (isPlainRecord(value)) {
                result['structuredContent'] = value;
            }
            return rpcResult(id, result);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return rpcResult(id, {
                content: [{ type: 'text', text: message }],
                isError: true,
            });
        }
        finally {
            this.inFlight.delete(key);
        }
    }
}
export function createMcpServer(options = {}) {
    return new McpServer(options);
}
/** Attach an `McpServer` to NDJSON stdio streams until `input` closes and all calls settle. */
export async function serveStdio(server, options = {}) {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const log = options.log;
    log?.(`${server.serverName} MCP server v${server.serverVersion} ready (${server.tools.length} tools)`);
    let buffer = '';
    const pending = new Set();
    const writeResponse = (response) => {
        output.write(`${JSON.stringify(response)}\n`);
    };
    const dispatchLine = (line) => {
        const trimmed = line.replace(/\r$/, '').trim();
        if (trimmed === '')
            return;
        const task = server.handleLine(trimmed)
            .then(response => {
            if (response !== undefined)
                writeResponse(response);
        })
            .catch(error => {
            const message = error instanceof Error ? error.message : String(error);
            log?.(`unhandled MCP error: ${message}`);
        })
            .finally(() => {
            pending.delete(task);
        });
        pending.add(task);
    };
    await new Promise((resolve, reject) => {
        input.setEncoding('utf8');
        const onData = (chunk) => {
            buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            let newlineIndex = buffer.indexOf('\n');
            while (newlineIndex >= 0) {
                const line = buffer.slice(0, newlineIndex);
                buffer = buffer.slice(newlineIndex + 1);
                dispatchLine(line);
                newlineIndex = buffer.indexOf('\n');
            }
        };
        const onEnd = () => {
            if (buffer !== '') {
                dispatchLine(buffer);
                buffer = '';
            }
            Promise.allSettled([...pending]).then(() => resolve(), reject);
        };
        const onError = (err) => {
            reject(err);
        };
        input.on('data', onData);
        input.once('end', onEnd);
        input.once('error', onError);
    });
}
//# sourceMappingURL=mcp.js.map