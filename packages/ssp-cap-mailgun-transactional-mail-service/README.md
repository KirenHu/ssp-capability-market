# Mailgun 事务邮件投递与追踪分析服务 (`ssp-cap-mailgun-transactional-mail-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-mailgun-transactional-mail-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Mailgun HTTP API v3 的无头发送域名查询、投递事件追踪与审批门控事务邮件发送服务。
- **适用边界**：支持 US/EU 区域或自定义端点覆写、发信域名与投递事件查询，并对事务邮件投递强制执行 approved: true 门控、域名防穿越与邮件头 CRLF 注入校验。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 Mailgun v3 服务端完成，生产部署需由宿主注入 MAILGUN_API_KEY 与 MAILGUN_DOMAIN。
  - 已彻底剥离宿主设置界面、本地账户文件与第三方 Schema 依赖，实现零外部 npm 依赖无状态运行。
  - 发信动作（send_message）强制要求显式传入 approved: true，防止未授权外发邮件。

## 面向系统的标准调用接口

### 环境与凭证注入

- `MAILGUN_API_KEY`: Mailgun Private API Key（必填，仅内存使用，错误自动脱敏）。
- `MAILGUN_DOMAIN` / `MAILGUN_REGION` / `MAILGUN_API_BASE`: 默认发信域名、区域（`us`/`eu`）与可选端点覆盖。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool mailgun_transactional_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `mailgun_transactional_ops`

Query Mailgun domains, delivery events, suppressions, and send approval-gated transactional emails via Mailgun HTTP API v3.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional Mailgun API base override (default us/eu api.mailgun.net/v3)"},"region":{"type":"string","enum":["us","eu"],"default":"us"},"domain":{"type":"string"},"action":{"type":"string","enum":["list_domains","list_events","send_message"]},"from":{"type":"string"},"to":{"type":"array","items":{"type":"string"}},"subject":{"type":"string"},"text":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
