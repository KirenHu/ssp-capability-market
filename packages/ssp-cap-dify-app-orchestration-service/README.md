# Dify 企业应用目录同步与工作流调用服务 (`ssp-cap-dify-app-orchestration-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-dify-app-orchestration-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 Dify 平台的无头企业应用目录同步、阻塞与 SSE 流式对话/工作流调用及租户隔离状态管理服务。
- **适用边界**：支持可配置 Dify API 基地址（https 或回环模拟地址）、应用目录同步落盘、阻塞/SSE 流式对话与工作流执行及密钥脱敏。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置页或动态工具注册面板；应用密钥通过环境变量注入，不会以明文持久化到 state.json。

## 面向系统的标准调用接口

### 环境与凭证注入

- `DIFY_BASE_URL`: Dify 服务基地址（如 `https://dify.corp.example` 或回环模拟地址）。
- `DIFY_API_KEY`: Dify 应用访问密钥（`app-...`，运行时注入不落盘）。
- `DIFY_CONSOLE_TOKEN`: 可选控制台同步鉴权令牌。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool dify_app_orchestrate --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `dify_app_orchestrate`

Synchronize Dify app catalogs, invoke Dify chat/workflow endpoints in blocking or SSE mode, and manage tenant app mappings inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Dify API base URL (or env DIFY_BASE_URL)"},"action":{"type":"string","enum":["sync_apps","invoke_chat","invoke_workflow","list_saved_apps"]},"query":{"type":"string"},"inputs":{"type":"object","default":{}},"user":{"type":"string","default":"ssp-user"},"response_mode":{"type":"string","enum":["blocking","streaming"],"default":"blocking"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
