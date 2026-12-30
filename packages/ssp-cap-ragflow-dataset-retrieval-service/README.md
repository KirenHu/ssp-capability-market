# RAGFlow 企业知识数据集检索与文档导出服务 (`ssp-cap-ragflow-dataset-retrieval-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-ragflow-dataset-retrieval-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 RAGFlow 企业知识库 API v1 的无头数据集/文档列表查询、混合向量关键词检索及文档推送服务。
- **适用边界**：支持通过 RAGFLOW_BASE_URL 与 RAGFLOW_API_KEY 查询知识数据集与文档列表、执行混合检索（/api/v1/retrieval）及向指定数据集推送文档。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 RAGFlow v1 服务端完成，生产部署需由宿主注入 RAGFLOW_BASE_URL 与 RAGFLOW_API_KEY。
  - 已彻底剥离宿主归档/上下文压缩插件依赖，零外部 npm 依赖无状态运行。
  - 所有外部返回文本片段自动经过提示词注入检测（security_warnings），API Key 在 401 及业务错误码返回时自动脱敏。

## 面向系统的标准调用接口

### 环境与凭证注入

- `RAGFLOW_BASE_URL`: RAGFlow 服务基地址（必填或通过 `base_url` 注入）。
- `RAGFLOW_API_KEY`: RAGFlow API Key（Bearer 认证，仅内存使用，错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool ragflow_dataset_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `ragflow_dataset_ops`

List RAGFlow datasets and documents, run hybrid vector/keyword chunk retrieval, and upload or download documents confined inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"RAGFlow server base URL (or env RAGFLOW_BASE_URL)"},"action":{"type":"string","enum":["list_datasets","list_documents","retrieve","push_doc"]},"dataset_id":{"type":"string"},"query":{"type":"string"},"top_k":{"type":"integer","minimum":1,"maximum":50,"default":5},"title":{"type":"string"},"content":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
