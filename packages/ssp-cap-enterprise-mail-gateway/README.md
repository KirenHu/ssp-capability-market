# 企业多协议邮件（IMAP/SMTP/Microsoft Graph）读写与草稿协同服务 (`ssp-cap-enterprise-mail-gateway`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-enterprise-mail-gateway`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向企业邮箱的多协议（IMAP/SMTP）读写、RFC822/.eml 解析、Markdown-to-HTML 安全清洗渲染、隔离草稿箱与 SQLite FTS5 本地邮件检索服务。
- **适用边界**：支持 mailparser 解析多编码邮件、sanitize-html 过滤 XSS 载荷、CRLF 邮件头注入拦截、显式 approved:true 发信门禁、SMTP/IMAP 实时通信及 --data 隔离 SQLite FTS5 缓存。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 禁用宿主机凭据文件探测（不读 ~/.config/* 或 ~/ 路径），邮件账号密码仅通过运行时环境变量 MAIL_PASSWORD 注入。
  - 非回环地址禁止明文 SMTP/IMAP 传输；SMTP 发信默认要求显式 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `MAIL_PASSWORD`: 当前调用租户邮箱密码/应用专用密码（不落盘，错误自动经 `accounts.scrub` 脱敏）。
- `<dataDir>/mail/{cache.db,drafts,queue}`: 租户隔离 SQLite FTS5 缓存与草稿存储。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool mail_parse_compose_and_draft --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `mail_parse_compose_and_draft`

Parse raw RFC822/.eml messages via mailparser, render/sanitize Markdown-to-HTML emails, and manage tenant-isolated drafts inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["parse_eml","compose_html","create_draft","list_drafts","get_draft","delete_draft"]},"eml_path":{"type":"string","description":"Relative path inside --data to .eml file"},"draft_id":{"type":"string"},"to":{"type":"array","items":{"type":"string"}},"subject":{"type":"string"},"markdown_body":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### `mail_imap_smtp_gateway`

Read/search mailboxes over IMAP4 or send approved emails over SMTP with tenant credential injection, SQLite FTS cache, and secret scrubbing.

- **输入 Schema**: `{"type":"object","required":["action","account"],"properties":{"action":{"type":"string","enum":["smtp_send","imap_list_folders","cache_search"]},"account":{"type":"object","description":"Per-tenant SMTP/IMAP host, port, user, secure flags (password injected via env MAIL_PASSWORD)"},"to":{"type":"array","items":{"type":"string"}},"subject":{"type":"string"},"text":{"type":"string"},"html":{"type":"string"},"query":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","result"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"result":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
