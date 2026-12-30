# Google Drive企业云盘读写服务 (`ssp-cap-google-drive-file-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-google-drive-file-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Google Drive API v3 的无头云盘文件检索、查询语法防注入转义、元信息读取、沙箱下载导出及审批门控上传服务。
- **适用边界**：支持通过 GDRIVE_ACCESS_TOKEN 与可选 GDRIVE_API_BASE 执行云盘文件查询、元数据获取、严格限定于 --data 的文件下载与审批门控文件上传。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 Google Drive v3 接口完成，生产部署需由宿主注入租户 OAuth2 访问令牌。
  - 已彻底移除桌面浏览器 OAuth 弹窗拉起代码，严格遵循无头运行规范。
  - 全部上传与下载文件路径严格限定在 --data 租户沙箱目录内，拒绝任何越权路径或外部符号链接。

## 面向系统的标准调用接口

### 环境与凭证注入

- `GDRIVE_ACCESS_TOKEN`: Google Drive OAuth2 访问令牌（必填，仅内存使用，错误自动脱敏）。
- `GDRIVE_API_BASE`: 可选 API 基地址覆盖（默认 `https://www.googleapis.com`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool google_drive_file_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `google_drive_file_ops`

Search/list Google Drive files with escaped query syntax, inspect metadata, download/export files strictly into --data, and perform approval-gated uploads.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base_url":{"type":"string","description":"Optional Drive API base URL override"},"action":{"type":"string","enum":["list","get_meta","download","upload","escape_query"]},"query":{"type":"string"},"file_id":{"type":"string"},"local_path":{"type":"string","description":"Relative path inside --data"},"page_size":{"type":"integer","minimum":1,"maximum":100,"default":20},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
