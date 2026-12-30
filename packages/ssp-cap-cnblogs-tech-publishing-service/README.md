# 博客园技术内容发布与素材管理服务 (`ssp-cap-cnblogs-tech-publishing-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-cnblogs-tech-publishing-service`
- **业务域**：`MARKETING_CONTENT_POSTER_DESIGN`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向博客园（CNBlogs）技术内容发布的零依赖账号校验、博文检索、YAML Frontmatter 解析与审批门禁发布服务。
- **适用边界**：支持租户隔离 Markdown 源文件与 Frontmatter 解析、账号与博文查询以及显式 approved:true 门禁控制的草稿/发布提交。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 禁用宿主机主目录状态路径探测，状态与 Markdown 输入路径均严格限定在租户 --data 目录内。
  - 保存或发布博文默认拦截，须显式传入 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `CNBLOGS_ACCESS_TOKEN`（或 `CNBLOGS_PAT`）: 博客园 OpenAPI 令牌（运行时环境变量注入）。
- `CNBLOGS_API_BASE`: 可选 API 基地址覆盖（用于回环模拟或自建代理）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool cnblogs_tech_publishing_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `cnblogs_tech_publishing_ops`

Query CNBlogs account/blog posts, parse Markdown frontmatter, and execute approval-gated post draft/publish operations via CNBlogs OpenAPI.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional CNBlogs API base URL override"},"action":{"type":"string","enum":["account_info","list_posts","get_post","parse_frontmatter","save_post"]},"post_id":{"type":"integer"},"markdown_path":{"type":"string","description":"Relative path inside --data"},"title":{"type":"string"},"body":{"type":"string"},"is_published":{"type":"boolean","default":false},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
