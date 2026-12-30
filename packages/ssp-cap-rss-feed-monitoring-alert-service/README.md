# 企业 RSS 资讯订阅监控与邮件预警服务 (`ssp-cap-rss-feed-monitoring-alert-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-rss-feed-monitoring-alert-service`
- **业务域**：`MARKETING_CONTENT_POSTER_DESIGN`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向企业资讯监控的 RSS/Atom 订阅管理、关键词过滤、持久化去重轮询及审批门禁 SMTP 邮件摘要预警服务。
- **适用边界**：支持租户隔离订阅源管理、基于 rss-parser 的 XML/Atom 抓取与去重持久化、防 SSRF 与 XXE 校验，以及基于 nodemailer 的审批门禁邮件摘要发送。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 默认启用 SSRF 防护，拒绝内网 IP、云元数据（169.254.169.254）及 file:// 协议订阅地址。
  - 发送 SMTP 摘要邮件须显式传入 approved: true，SMTP 密码仅通过环境变量 SSP_RSS_SMTP_PASS 注入且在报错中完全脱敏。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SSP_RSS_SMTP_PASS`: SMTP 邮箱认证密码（运行时环境变量注入，永不写入配置文件或错误日志）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool rss_monitor_and_digest --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `rss_monitor_and_digest`

Manage RSS/Atom feed subscriptions inside --data, poll feeds via rss-parser with keyword filtering and seen-item deduplication, and send approval-gated SMTP digests via nodemailer.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["list_feeds","add_feed","remove_feed","poll_once","send_digest"]},"feed_name":{"type":"string"},"feed_url":{"type":"string"},"keywords":{"type":"array","items":{"type":"string"}},"smtp":{"type":"object"},"allow_private_urls":{"type":"boolean","default":false},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
