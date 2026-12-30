# GitCode 代码仓合并请求（MR）、Issue、评论与附件上传 API 服务 (`ssp-cap-gitcode-mr-issue-ops`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-gitcode-mr-issue-ops`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 GitCode OpenAPI v5 的无头合并请求（MR）、Issue、评论与沙箱附件图床读写协同服务。
- **适用边界**：支持通过 GITCODE_TOKEN 与可选 GITCODE_API_BASE 执行 MR/Issue 查询、创建、评论发布及严格限定于 --data 的图片附件上传。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户 GITCODE_TOKEN。
  - 已禁用本地 git remote 子进程探测，凭据严格仅从运行时环境变量 GITCODE_TOKEN 解析。
  - 附件上传路径严格限定于 --data 租户沙箱目录内，且单文件大小上限 20MB。

## 面向系统的标准调用接口

### 环境与凭证注入

- `GITCODE_TOKEN`: GitCode Personal Access Token（必填，仅内存使用，错误自动脱敏）。
- `GITCODE_API_BASE`: 可选 API 基地址（默认 `https://api.gitcode.com/api/v5`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool gitcode_mr_issue_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `gitcode_mr_issue_ops`

List/inspect/create GitCode merge requests and issues, post comments, and upload sandboxed attachments via GitCode OpenAPI v5.

- **输入 Schema**: `{"type":"object","required":["owner","repo","action"],"properties":{"api_base":{"type":"string","description":"GitCode API base URL (default https://api.gitcode.com/api/v5 or env GITCODE_API_BASE)"},"owner":{"type":"string"},"repo":{"type":"string"},"action":{"type":"string","enum":["list_mrs","get_mr","create_mr","list_issues","create_issue","post_comment"]},"number":{"type":"integer","minimum":1},"title":{"type":"string"},"body":{"type":"string"},"attachment_path":{"type":"string","description":"Optional relative path inside --data"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
