# 群晖（Synology DSM）企业级 NAS 存储健康巡检与只读运维服务 (`ssp-cap-synology-dsm-readonly-ops`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-synology-dsm-readonly-ops`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向群晖（Synology DSM）企业级 NAS 的无头只读存储健康巡检、RAID/SMART 异常分析与系统概览服务。
- **适用边界**：支持 DSM Web API 登录鉴权与会话自动注销、系统与存储池/卷/磁盘健康巡检及白名单只读 SYNO.* 接口查询。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 严格只读策略：本地拦截 shutdown、reboot、delete、create、stop 等变更方法，返回 E_READONLY_VIOLATION。
  - 已剥离 SSH/Docker CLI/OpenVPN 子进程模块，仅通过纯 HTTP/HTTPS DSM Web API 通信。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SYNOLOGY_URL`: 群晖 DSM 管理地址（例如 `https://nas.corp.local:5001`）。
- `SYNOLOGY_USERNAME` / `SYNOLOGY_PASSWORD`: 只读巡检账号与密码（运行时环境变量注入）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool synology_dsm_readonly_inspect --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `synology_dsm_readonly_inspect`

Authenticate against Synology DSM Web API (/webapi/auth.cgi & /webapi/entry.cgi), collect system/storage/volume overview, and run read-only health analysis.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"endpoint":{"type":"string","description":"Synology DSM URL e.g. http://192.168.1.10:5000 (or env SYNOLOGY_URL)"},"action":{"type":"string","enum":["overview","health_check","query_api"]},"api":{"type":"string","description":"Read-only SYNO.* API name (e.g. SYNO.Core.System)"},"method":{"type":"string","default":"info"},"version":{"type":"integer","minimum":1,"default":1},"allow_insecure_tls":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
