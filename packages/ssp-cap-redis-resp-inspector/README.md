# Redis 原生 RESP2 协议只读探查与键值诊断服务 (`ssp-cap-redis-resp-inspector`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-redis-resp-inspector`
- **业务域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：基于零依赖原生 Node.js TCP/TLS 的 Redis RESP2 协议只读探查、游标扫描与键值诊断服务。
- **适用边界**：支持只读 PING、INFO/DBSIZE 诊断、有界游标 SCAN 及 string/hash/list/set/zset/stream 键值与 TTL 探查，硬阻断所有写命令与危险管理命令。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 严格只读模式，拒绝一切写操作或高危命令（FLUSHALL、FLUSHDB、SET、DEL、CONFIG SET、EVAL 等）。
  - 单次响应严格受限于 MAX_REPLY_BYTES 与 MAX_SCAN_KEYS 内存预算。

## 面向系统的标准调用接口

### 环境与凭证注入

- `REDIS_PASSWORD`: 可选 Redis AUTH 密码（通过运行时环境变量注入，错误日志自动脱敏）。
- `REDIS_USERNAME`: 可选 Redis ACL 用户名。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool redis_resp_readonly_inspect --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `redis_resp_readonly_inspect`

Connect to Redis via pure-Node RESP TCP/TLS, run bounded cursor-based SCAN, inspect key types/TTL/values (string/hash/list/set/zset/stream), and collect INFO/DBSIZE diagnostics (strictly read-only).

- **输入 Schema**: `{"type":"object","required":["host","action"],"properties":{"host":{"type":"string"},"port":{"type":"integer","minimum":1,"maximum":65535,"default":6379},"username":{"type":"string","default":""},"db":{"type":"integer","minimum":0,"maximum":15,"default":0},"tls":{"type":"boolean","default":false},"action":{"type":"string","enum":["ping","info","scan_keys","inspect_key"]},"pattern":{"type":"string","default":"*"},"key":{"type":"string"},"count":{"type":"integer","minimum":1,"maximum":500,"default":50}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
