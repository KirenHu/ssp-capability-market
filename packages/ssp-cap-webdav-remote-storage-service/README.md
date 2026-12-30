# 通用 WebDAV 企业网盘与文件存取服务 (`ssp-cap-webdav-remote-storage-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-webdav-remote-storage-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Nextcloud、坚果云、群晖 NAS、123 云盘等标准 RFC 4918 WebDAV 服务端的企业网盘目录列举、流式上传下载、重命名自愈与多远程配置服务。
- **适用边界**：支持 OPTIONS/PROPFIND/GET/PUT/MKCOL/MOVE/DELETE 全协议操作、自动探测 PROPFIND body 与自动建目录能力、防登录页重定向守卫、及严格的 --data 本地文件沙箱约束。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置页或历史旧目录自动迁移，所有配置与凭据仅通过 WEBDAV_URL/WEBDAV_USER/WEBDAV_PASSWORD 或 --data 沙箱内配置提供。
  - 高危写入（delete/move）默认要求显式 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `WEBDAV_URL`: WebDAV 端点地址（如 `https://dav.example.com/remote.php/dav/files/user/`）。
- `WEBDAV_USER` / `WEBDAV_PASSWORD`: WebDAV Basic Auth 账号与应用密码（不落盘、错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool webdav_storage_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `webdav_storage_ops`

Perform RFC 4918 WebDAV remote storage operations (check, list/PROPFIND, stat, read, download, upload, mkdir/MKCOL, move, delete) with self-healing interop and --data local file confinement.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"url":{"type":"string","description":"WebDAV base URL (or env WEBDAV_URL)"},"action":{"type":"string","enum":["check","list","stat","read","download","upload","mkdir","move","delete"]},"local_path":{"type":"string","description":"Relative path inside --data for upload/download"},"remote_path":{"type":"string","default":"/"},"dest_remote_path":{"type":"string"},"max_bytes":{"type":"integer","minimum":1,"maximum":10485760,"default":262144},"approved":{"type":"boolean","default":false,"description":"Required true for delete/move/overwrite"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
