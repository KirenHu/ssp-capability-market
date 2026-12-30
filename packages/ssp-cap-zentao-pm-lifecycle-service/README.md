# 禅道项目管理与缺陷流转服务 (`ssp-cap-zentao-pm-lifecycle-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-zentao-pm-lifecycle-service`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向禅道（ZenTao）项目管理系统的无头产品/项目/执行/需求/任务/缺陷生命周期操作服务，内置离线 vendored zentao-cli 与租户级配置隔离。
- **适用边界**：支持通过 ZENTAO_CONFIG_FILE=<dataDir>/zentao.json 隔离多租户凭据，对模块、动作与参数做严格白名单校验并防止 CLI 参数注入。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已永久剔除上游 lib/client.js（含双许可 Apache-2.0 OR MPL-2.0 的内嵌 DOMPurify），仅提供无头 CLI/MCP 接口。
  - 生产使用需预先在 <dataDir>/zentao.json 配置有效禅道服务器地址与访问令牌。

## 面向系统的标准调用接口

### 环境与凭证注入

- `ZENTAO_CONFIG_FILE`: 自动绑定至 `<dataDir>/zentao.json`（不读取宿主机目录）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool zentao_pm_execute --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `zentao_pm_execute`

Execute ZenTao project management operations (products, projects, stories, tasks, bugs, executions, docs) via vendored zentao-cli with isolated per-tenant config inside --data.

- **输入 Schema**: `{"type":"object","required":["module","action"],"properties":{"server_url":{"type":"string","description":"ZenTao server URL (or configured in <dataDir>/zentao.json)"},"module":{"type":"string","enum":["auth","product","project","execution","story","task","bug","doc"]},"action":{"type":"string","enum":["list","get","create","update","resolve","start","finish","status"]},"args":{"type":"object","default":{}},"pick":{"type":"array","items":{"type":"string"}}}}`
- **输出 Schema**: `{"type":"object","required":["ok","module","action"],"properties":{"ok":{"type":"boolean"},"module":{"type":"string"},"action":{"type":"string"},"data":{"type":["object","array","null"]},"error":{"type":["object","null"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
