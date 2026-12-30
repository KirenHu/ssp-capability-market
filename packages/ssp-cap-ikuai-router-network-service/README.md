# 爱快企业路由器网络状态与配置服务 (`ssp-cap-ikuai-router-network-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-ikuai-router-network-service`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向爱快（iKuai）企业软路由的无头状态监控、接口/在线终端/DHCP/DNS/静态路由查询与默认只读锁保护服务。
- **适用边界**：支持通过 IKUAI_URL、IKUAI_USERNAME、IKUAI_PASSWORD 注入认证会话并执行系统状态、接口、在线设备、DHCP 池/绑定、DNS 及静态路由查询；默认 IKUAI_ALLOW_WRITES=0 拒绝一切写操作。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环爱快模拟服务端完成登录、Cookie 会话及只读锁校验，生产部署需由宿主注入 IKUAI_URL / IKUAI_USERNAME / IKUAI_PASSWORD。
  - 已彻底移除本地凭据文件回读逻辑，所有配置仅来源于运行时环境变量或单次请求参数。
  - 默认启用只读锁（IKUAI_ALLOW_WRITES=0），禁止任何 add/edit/delete 路由配置写入。

## 面向系统的标准调用接口

### 环境与凭证注入

- `IKUAI_URL`: 爱快路由器管理地址（支持 `http://` / `https://`）。
- `IKUAI_USERNAME` / `IKUAI_PASSWORD`: 路由器登录账号与密码（仅运行时注入，MD5 登录且错误自动脱敏）。
- `IKUAI_ALLOW_WRITES`: 写权限开关（默认 `0` 只读锁，禁止非查询写操作）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool ikuai_router_query --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `ikuai_router_query`

Authenticate against an iKuai router (POST /Action/login) and query system status, interfaces, online devices, DHCP pools/bindings, DNS, or static routes (read-only by default).

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"url":{"type":"string","description":"iKuai router management URL (or env IKUAI_URL)"},"action":{"type":"string","enum":["status","interfaces","online_devices","dhcp_pools","dhcp_bindings","dns_config","static_routes"]},"limit":{"type":"integer","minimum":1,"maximum":500,"default":50}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
