# Slack 企业工作区消息与文件协作服务 (`ssp-cap-slack-workspace-messaging-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-slack-workspace-messaging-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向企业 Slack 工作区的无头鉴权检测、频道列举、频道/线程历史拉取与受控消息推送（含超长 Markdown 自动降级纯文本）服务。
- **适用边界**：基于官方 @slack/web-api 与 undici，支持自定义 slack_api_url 代理/回环地址、中文本地化错误诊断、非法代理环境变量免疫及发信显式 approved:true 守卫。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已永久剥离上游自更新器模块与宿主机配置注入，不执行后台更新检查。
  - 变更操作（post_message、reply_thread）默认要求显式 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SLACK_BOT_TOKEN`: Slack Bot Token（`xoxb-...`，必填）。
- `SLACK_API_URL`: 可选 Slack Web API 基地址（默认 `https://slack.com/api/`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool slack_workspace_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `slack_workspace_ops`

Verify Slack workspace auth, list channels, fetch channel/thread history, post formatted notifications/replies, and upload files (<=50MB inside --data) via @slack/web-api.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"slack_api_url":{"type":"string","description":"Optional Slack Web API base URL override (default https://slack.com/api/ or env SLACK_API_URL)"},"action":{"type":"string","enum":["health","list_channels","history","thread","post_message","reply_thread"]},"channel":{"type":"string"},"text":{"type":"string"},"thread_ts":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":100,"default":20},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
