# Telegram机器人消息与群组操作服务 (`ssp-cap-telegram-bot-operations`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-telegram-bot-operations`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Telegram Bot API 的无头机器人信息查询、消息拉取与审批门禁消息/图片发送服务。
- **适用边界**：支持 getMe、getChat、getUpdates 只读查询及显式 approved:true 门禁控制的发信、编辑、删除与媒体发送，内置 4096 字符长度校验与 429 retry_after 透传。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 发送、编辑、删除消息及发图操作默认阻断，需显式传入 approved: true。
  - Bot API 单条文本消息上限 4096 字符，超长默认返回 E_MESSAGE_TOO_LONG（可选开启 chunk_long_message 自动分片）。

## 面向系统的标准调用接口

### 环境与凭证注入

- `TELEGRAM_BOT_TOKEN`: Telegram Bot 令牌（必填，仅通过运行时环境变量注入）。
- `TELEGRAM_API_BASE`: 可选 Bot API 基地址（默认 `https://api.telegram.org`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool telegram_bot_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `telegram_bot_ops`

Call Telegram Bot API (getMe, getChat, getUpdates, sendMessage, editMessageText, deleteMessage, sendPhoto) with strict URL bot-token redaction and write approval gating.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional Telegram Bot API origin (default https://api.telegram.org or env TELEGRAM_API_BASE)"},"action":{"type":"string","enum":["get_me","get_chat","get_updates","send_message","edit_message","delete_message","send_photo"]},"chat_id":{"type":["string","integer"]},"message_id":{"type":"integer"},"text":{"type":"string"},"photo_path":{"type":"string","description":"Optional relative image path inside --data for send_photo"},"chunk_long_message":{"type":"boolean","default":false},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","boolean"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
