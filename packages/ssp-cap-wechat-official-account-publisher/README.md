# 微信公众号排版与图文发布服务 (`ssp-cap-wechat-official-account-publisher`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-wechat-official-account-publisher`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向微信公众号开放平台的无头 Markdown 内联排版、Pillow 封面图生成、永久素材/草稿箱上传与审批门控图文发布服务。
- **适用边界**：支持将安全沙箱内的 Markdown 转为微信兼容内联 CSS HTML、离线双架构 Pillow 900x383 封面生成、可配置微信 API 端点调用及审批发布门禁。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 离线渲染依赖内置双架构 Linux Pillow（MIT-CMU）车轮；最小化 Linux 容器若无系统 CJK 字体，封面渲染自动回退至 Pillow 内置默认位图字体。
  - 不含桌面端设置面板，submit_publish 强制要求 approved=true 方可向微信接口提交发布。

## 面向系统的标准调用接口

### 环境与凭证注入

- `WECHAT_APPID` / `WECHAT_APPSECRET`: 微信公众号开发者凭据（运行时注入，不落盘）。
- `WECHAT_API_BASE`: 可选微信开放平台基地址（默认 `https://api.weixin.qq.com`，或本地回环模拟地址）。
- `SSP_PYTHON`: 可选离线 venv Python 解释器路径（由容器探针自动注入）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool wechat_oa_render_and_publish --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `wechat_oa_render_and_publish`

Render Markdown into WeChat-compatible inline-CSS HTML, generate cover images via Pillow, upload permanent materials/drafts, and trigger approval-gated publication via WeChat Official Account API.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional WeChat API base URL (default https://api.weixin.qq.com or env WECHAT_API_BASE)"},"action":{"type":"string","enum":["render_markdown","make_cover","upload_cover","add_draft","submit_publish"]},"markdown_path":{"type":"string","description":"Relative path inside --data"},"title":{"type":"string"},"cover_path":{"type":"string"},"draft_media_id":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
