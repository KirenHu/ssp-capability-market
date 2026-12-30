# Google日历与任务协同服务 (`ssp-cap-google-calendar-tasks-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-google-calendar-tasks-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 Google Calendar v3 与 Google Tasks v1 的无头 OAuth2 令牌续期、日程/任务查询、RFC 3339 时区边界处理与审批门控写入协同服务。
- **适用边界**：支持从 --data/google-tokens.json 读取租户 OAuth2 refresh_token 并通过 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET 自动换取访问令牌，查询日历/事件/任务列表/任务，并对写入操作强制审批门控。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 Google OAuth2/Calendar/Tasks 接口完成，生产部署需由宿主注入租户 OAuth2 凭据与初始 refresh_token。
  - 已彻底剥离交互式桌面浏览器 OAuth 登录流（lib/oauth-flow.js），严格遵循无头运行规范。
  - 所有 OAuth 令牌缓存均强制隔离于 <dataDir>/google-tokens.json，绝不读取宿主家目录。

## 面向系统的标准调用接口

### 环境与凭证注入

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth2 客户端凭据（必填，仅内存使用，错误自动脱敏）。
- `<dataDir>/google-tokens.json`: 租户隔离 OAuth2 `refresh_token` / `access_token` 持久化文件（严格限定于 `--data`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool google_calendar_tasks_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `google_calendar_tasks_ops`

Refresh OAuth2 access tokens, list Google Calendars/events/tasklists/tasks with RFC 3339 timezone handling, and execute approval-gated event/task writes.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["list_calendars","list_events","create_event","list_tasklists","list_tasks","create_task"]},"calendar_id":{"type":"string","default":"primary"},"tasklist_id":{"type":"string"},"time_min":{"type":"string"},"time_max":{"type":"string"},"payload":{"type":"object"},"approved":{"type":"boolean","default":false},"endpoint_overrides":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
