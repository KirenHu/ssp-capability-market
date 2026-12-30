# Cloudflare D1 数据库只读优先词法护栏与审批写入服务 (`ssp-cap-cloudflare-d1-governed-sql`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-cloudflare-d1-governed-sql`
- **业务域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Cloudflare D1 无服务器 SQLite 数据库的只读优先 SQL 词法护栏、库表探查与审批门禁写入服务。
- **适用边界**：支持 D1 数据库列表与表结构探查、严格词法只读查询（阻断多语句与写语句）及显式 approved:true 门禁控制的 DML/DDL 执行。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 只读查询经由词法解析器校验，拦截一切多语句、DELETE/DROP/INSERT/UPDATE 等非只读语句。
  - 写入操作须显式传入 approved: true，且 API 令牌仅通过环境变量注入、不落盘并在异常中脱敏。

## 面向系统的标准调用接口

### 环境与凭证注入

- `CLOUDFLARE_ACCOUNT_ID`: Cloudflare 32 位十六进制账户 ID。
- `CLOUDFLARE_D1_API_TOKEN`（或 `SSP_D1_TOKEN_<DB>`）: Cloudflare D1 API Bearer 令牌（运行时环境变量注入）。
- `CLOUDFLARE_API_BASE`: 可选 API 基地址（默认 `https://api.cloudflare.com/client/v4`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool cloudflare_d1_governed_sql --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `cloudflare_d1_governed_sql`

List Cloudflare D1 databases, inspect schemas/stats/health, run parameterized read-only SELECT queries, and execute approval-gated write SQL via Cloudflare D1 HTTP API.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional Cloudflare API base URL override"},"account_id":{"type":"string"},"database_id":{"type":"string"},"database_name":{"type":"string","default":"primary"},"action":{"type":"string","enum":["list_databases","schema","query_readonly","exec_write"]},"sql":{"type":"string"},"params":{"type":"array","items":{}},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
