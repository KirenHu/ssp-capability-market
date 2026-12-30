# OpenProject 项目管理、工作包、工时与成员全量 API 服务 (`ssp-cap-openproject-pms`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-openproject-pms`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 OpenProject HAL+JSON API v3 的无头项目、工作包、工时记录、成员管理与沙箱附件上传协同服务。
- **适用边界**：支持通过 OPENPROJECT_BASE_URL 与 OPENPROJECT_API_TOKEN 查询项目/工作包/工时记录、执行审批门控的工作包创建以及严格限定在 --data 沙箱内的附件上传。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 OpenProject HAL+JSON v3 服务端完成，生产部署需由宿主注入 OPENPROJECT_BASE_URL 与 OPENPROJECT_API_TOKEN。
  - 已剥离宿主入口及 process.cwd() 附件路径回退，附件读写严格限定在 --data 租户沙箱目录内。
  - 写操作（create_work_package、upload_attachment）强制要求显式传入 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `OPENPROJECT_BASE_URL`: OpenProject 服务基地址（必填或通过 `base_url` 注入）。
- `OPENPROJECT_API_TOKEN`: OpenProject API Token（Basic `apikey:<token>`，仅内存使用，错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool openproject_pms_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `openproject_pms_ops`

Manage OpenProject projects, work packages, members, time entries, and sandboxed attachments via OpenProject HAL+JSON API v3.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"OpenProject base URL (or env OPENPROJECT_BASE_URL)"},"action":{"type":"string","enum":["list_projects","list_work_packages","get_work_package","create_work_package","list_time_entries","upload_attachment"]},"project_id":{"type":["string","integer"]},"work_package_id":{"type":["string","integer"]},"payload":{"type":"object"},"file_path":{"type":"string","description":"Relative path inside --data for upload_attachment"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
