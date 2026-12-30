# 语雀（Yuque）企业知识库与文档 OpenAPI 读写检索服务 (`ssp-cap-yuque-kb-openapi`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-yuque-kb-openapi`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向语雀（Yuque）企业知识库与文档的零依赖 OpenAPI v2 检索、读取及审批门禁写入服务。
- **适用边界**：支持用户信息查询、知识库列表、文档目录与正文读取、全文检索以及显式 approved:true 门禁控制的文档创建与更新。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 创建、更新等写操作默认拦截，须显式传入 approved: true 方可提交。
  - 非回环地址仅允许 HTTPS 协议，防止明文传输令牌。

## 面向系统的标准调用接口

### 环境与凭证注入

- `YUQUE_TOKEN`: 语雀 OpenAPI 个人或应用 Token（必填，通过环境变量注入）。
- `YUQUE_BASE_URL`: 可选 API 基地址（默认 `https://www.yuque.com/api/v2`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool yuque_kb_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `yuque_kb_ops`

Query Yuque user profile, list knowledge repositories and documents, read Markdown content, search docs, and execute approval-gated doc creation/updates via Yuque OpenAPI v2.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Yuque API base URL (default https://www.yuque.com/api/v2 or env YUQUE_BASE_URL)"},"action":{"type":"string","enum":["get_user","list_repos","list_docs","get_doc","search","create_doc","update_doc"]},"login":{"type":"string"},"namespace":{"type":"string"},"slug":{"type":"string"},"query":{"type":"string"},"title":{"type":"string"},"body":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
