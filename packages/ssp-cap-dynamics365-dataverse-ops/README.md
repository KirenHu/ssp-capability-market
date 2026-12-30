# Microsoft Dynamics 365 / Dataverse 企业治理与安全运维服务 (`ssp-cap-dynamics365-dataverse-ops`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-dynamics365-dataverse-ops`
- **业务域**：`MANUFACTURING_SCM_LOGISTICS_ERP`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 Microsoft Dynamics 365 / Dataverse 的企业 OAuth2 认证、EntityDefinitions 元数据治理、受控 OData v9.2 分页查询与本地契约缓存服务。
- **适用边界**：支持 Entra ID 客户端凭据流（含并发令牌请求去重）、可配置 authorityUrl 代理/回环地址、默认只读防写守卫（setDataWriteResolver）、429 Retry-After 重试与 Dataverse 错误码解析。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已剔除顶层 90KB React 桌面 UI（client.js），仅保留纯无头 Dataverse Web API 客户端（lib/client.js）与契约治理引擎。
  - 业务写入操作（POST/PATCH/DELETE）默认被能力守卫拦截，避免未经授权的数据篡改。

## 面向系统的标准调用接口

### 环境与凭证注入

- `D365_CONFIG_FILE`: 自动绑定至 `<dataDir>/d365.config.json`。
- `D365_TENANT_ID` / `D365_CLIENT_ID` / `D365_CLIENT_SECRET`（或 `D365_<ENV>_*`）: Entra ID OAuth2 客户端凭据。
- `D365_AUTHORITY_URL`: 可选 OAuth2 授权端点覆盖（用于私有代理或回环模拟）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool d365_dataverse_query_and_metadata --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `d365_dataverse_query_and_metadata`

Authenticate via OAuth2 client-credentials, inspect Dynamics 365 Dataverse EntityDefinitions metadata, execute bounded OData v9.2 queries, and cache entity contracts inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"env_url":{"type":"string","description":"Dataverse environment URL (or configured in <dataDir>/d365.config.json)"},"authority_url":{"type":"string","description":"Optional OAuth2 authority URL override"},"action":{"type":"string","enum":["health","list_entities","query_entity","inspect_contract"]},"entity_set":{"type":"string","description":"e.g. accounts, contacts"},"select":{"type":"array","items":{"type":"string"}},"filter":{"type":"string"},"top":{"type":"integer","minimum":1,"maximum":200,"default":20}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
