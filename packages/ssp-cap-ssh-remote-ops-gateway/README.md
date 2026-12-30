# SSH远程主机连接池与安全运维引擎 (`ssp-cap-ssh-remote-ops-gateway`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-ssh-remote-ops-gateway`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向企业 Linux 运维的无头 SSH2 远程连接池、危险命令策略引擎、自动凭据脱敏、strict known_hosts 防中间人校验及沙箱化 SFTP 文件传输服务。
- **适用边界**：基于纯 JS vendor/ssh2.cjs（跨 linux/amd64 与 linux/arm64 零原生依赖），支持 --data 隔离 SSH 配置/密钥/known_hosts、命令危险分级拦截、输出自动脱敏及 SFTP 双向传输。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 禁用宿主机 ~/.ssh/config、~/.ssh/id_* 与 ~/.ssh/known_hosts 自动读取，租户必须在 --data/ssh-state/ 内提供配置与密钥。
  - 默认开启危险命令策略（拦截 rm -rf /、mkfs、reboot 等）与 strict known_hosts 校验。

## 面向系统的标准调用接口

### 环境与凭证注入

- `<dataDir>/ssh-state/config`: 租户隔离 OpenSSH 配置文件（所有 IdentityFile 必须位于 `--data` 沙箱内）。
- `<dataDir>/ssh-state/known_hosts`: 租户隔离主机指纹文件（strict 模式防 MITM）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool ssh_host_inventory_and_policy --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `ssh_host_inventory_and_policy`

List configured SSH hosts inside --data, inspect safety policy tier for a proposed command (read-only vs write vs blocked), and test host reachability.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["list_hosts","classify_command","test_host"]},"host_alias":{"type":"string"},"command":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### `ssh_exec_and_sftp`

Execute a policy-checked command over SSH2 or transfer files via SFTP with local paths strictly confined inside --data and automatic secret redaction.

- **输入 Schema**: `{"type":"object","required":["host_alias","action"],"properties":{"host_alias":{"type":"string"},"action":{"type":"string","enum":["exec","sftp_get","sftp_put"]},"command":{"type":"string"},"remote_path":{"type":"string"},"local_path":{"type":"string","description":"Relative path inside --data"},"timeout_ms":{"type":"integer","minimum":1000,"maximum":300000,"default":30000}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","result"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"redacted":{"type":"boolean"},"result":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
