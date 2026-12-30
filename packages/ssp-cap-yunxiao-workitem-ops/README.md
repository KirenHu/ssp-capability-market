# 阿里云云效 DevOps 缺陷与工作项查询、流转及更新服务 (`ssp-cap-yunxiao-workitem-ops`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-yunxiao-workitem-ops`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向阿里云云效（Yunxiao）DevOps 平台的无头缺陷与工作项检索、详情读取及写门禁状态流转服务。
- **适用边界**：支持按组织与项目隔离的工作项列表筛选（状态/迭代/处理人/关键字）、单工单详情解析及显式 write_enabled:true 写门禁状态流转，兼容可配置云效 OpenAPI 网关或回环模拟端点。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 禁用宿主机主目录配置文件探测，YAML 配置必须位于租户 --data 目录内或通过环境变量注入。
  - 默认关闭写操作（write_enabled=false），状态变更须显式开启 write_enabled: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `YUNXIAO_TOKEN`: 云效个人访问令牌（必填，仅通过运行时环境变量注入）。
- `YUNXIAO_HOST`: 可选云效 OpenAPI 网关（默认 `https://openapi-rdc.aliyuncs.com`）。
- `YUNXIAO_ORG_ID`: 可选默认组织 ID。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool yunxiao_workitem_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `yunxiao_workitem_ops`

List, inspect, filter, and perform policy-gated status transitions on Alibaba Cloud Yunxiao workitems/bugs via Yunxiao OpenAPI.

- **输入 Schema**: `{"type":"object","required":["organization_id","project_id","action"],"properties":{"host":{"type":"string","description":"Yunxiao API host (or env YUNXIAO_HOST)"},"organization_id":{"type":"string"},"project_id":{"type":"string"},"action":{"type":"string","enum":["list_workitems","get_detail","change_status"]},"config_file":{"type":"string","description":"Optional relative YAML config file inside --data"},"workitem_id":{"type":"string"},"status_name":{"type":"string"},"keyword":{"type":"string"},"sprint":{"type":"string"},"assignee":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":100},"write_enabled":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
