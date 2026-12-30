# 思源笔记知识库读写与结构化归档服务 (`ssp-cap-siyuan-knowledge-archive-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-siyuan-knowledge-archive-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向思源笔记（SiYuan）内核 API 的知识库列表、转义 SQL 块检索、Markdown 导出及逐笔记本权限控制归档服务。
- **适用边界**：支持笔记本查询、防注入 SQL 块搜索、文档正文导出、租户隔离逐笔记本读写权限持久化及审批门禁文档归档。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 思源接口统一返回 HTTP 200，本服务严格以响应体 code === 0 判成功，非 0 一律返回脱敏错误。
  - 归档写入需同时满足笔记本具备写权限（w: true）及显式 approved: true。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SIYUAN_BASE_URL`: 思源内核地址（例如 `http://127.0.0.1:6806`）。
- `SIYUAN_TOKEN`: 思源 API Token（通过运行时环境变量注入，错误日志自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool siyuan_knowledge_archive_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `siyuan_knowledge_archive_ops`

List SiYuan notebooks, search blocks via SQL, read document Markdown, and archive structured notes with per-notebook permission enforcement.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"SiYuan kernel URL (or env SIYUAN_BASE_URL)"},"action":{"type":"string","enum":["list_notebooks","search_blocks","read_doc","archive_doc","set_permissions"]},"notebook_id":{"type":"string"},"doc_id":{"type":"string"},"query":{"type":"string"},"title":{"type":"string"},"markdown":{"type":"string"},"permissions":{"type":"object"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
