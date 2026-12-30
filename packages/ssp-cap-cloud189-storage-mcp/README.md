# 天翼云盘（Cloud189）企业网盘标准 MCP 文件检索与存储操作服务 (`ssp-cap-cloud189-storage-mcp`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-cloud189-storage-mcp`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向天翼云盘（Cloud189）企业网盘的无头目录列表、文件检索、签名下载地址获取及审批门禁建目录服务。
- **适用边界**：支持租户隔离会话文件加载、19 位大整数文件 ID 无损解析、文件检索与下载链接签发，以及显式 approved:true 门禁控制的目录创建。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 禁用宿主机主目录 ~/.cloud189/session.json 回退读取，会话文件必须存放在租户 --data 目录内。
  - 目录创建等写操作默认阻断，须显式传入 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `CLOUD189_API_BASE`: 可选天翼云盘 PC API 基地址（默认 `https://api.cloud.189.cn`）。
- `CLOUD189_CLOUD_BASE`: 可选天翼云盘 Web API 基地址（默认 `https://cloud.189.cn`）。
- 会话文件：租户 `--data/cloud189-session.json`（含 `pc_sessionKey`、`pc_sessionSecret` 等字段）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool cloud189_storage_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `cloud189_storage_ops`

List, search, resolve download URLs, and manage folders/files on China Telecom Cloud189 using tenant-isolated session state inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"api_base":{"type":"string","description":"Optional Cloud189 API origin override"},"cloud_base":{"type":"string","description":"Optional Cloud189 Web origin override"},"session_file":{"type":"string","description":"Optional relative session JSON path inside --data (default cloud189-session.json)"},"action":{"type":"string","enum":["list_files","search","get_download_url","mkdir"]},"folder_id":{"type":"string","default":"-11"},"keyword":{"type":"string"},"file_id":{"type":"string"},"name":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
