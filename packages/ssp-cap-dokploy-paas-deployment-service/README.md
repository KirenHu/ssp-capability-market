# Dokploy 容器应用部署与运维服务 (`ssp-cap-dokploy-paas-deployment-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-dokploy-paas-deployment-service`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Dokploy 自托管 PaaS 平台的无头项目查询、应用详情读取、部署历史追踪与审批门控触发部署服务。
- **适用边界**：支持通过环境变量或入参注入 Dokploy 服务地址与 API Key，查询项目/应用/部署记录，并对 deploy/redeploy 写操作强制执行 approved: true 门控。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户 DOKPLOY_URL 与 DOKPLOY_API_KEY。
  - 已彻底剥离宿主插件界面及 ~/.agents/dokploy.json 本地凭据存储，所有诊断日志仅在显式提供 --data 沙箱内落盘。
  - Dokploy REST API 不提供容器实时日志流接口，部署触发后需通过 list_deployments 轮询构建状态。

## 面向系统的标准调用接口

### 环境与凭证注入

- `DOKPLOY_URL`: Dokploy 服务端地址（必填或通过入参 `base_url` 注入，仅允许 `http://` / `https://`）。
- `DOKPLOY_API_KEY`: Dokploy API 密钥（必填，仅内存使用，不落盘，错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool dokploy_paas_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `dokploy_paas_ops`

Inspect Dokploy projects, applications, and deployment history, or trigger approval-gated application deploy/redeploy via Dokploy REST API.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Dokploy server URL (or env DOKPLOY_URL)"},"action":{"type":"string","enum":["list_projects","get_application","list_deployments","deploy","redeploy"]},"project_id":{"type":"string"},"application_id":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
