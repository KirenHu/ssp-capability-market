# WeKnora 企业知识库管理与入库服务 (`ssp-cap-weknora-kb-management-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-weknora-kb-management-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向企业 WeKnora 知识库平台的无头知识库盘点、本地文件沙箱上传入库、URL 防 SSRF 抓取导入、文档解析查询与混合分块检索服务。
- **适用边界**：支持 X-API-Key / X-Tenant-ID 凭据注入、知识库白名单隔离、本地上传路径真实路径（realpath）沙箱防逃逸与默认拦截内网/回环 URL SSRF 保护。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 高危删除/重解析操作不含交互式弹窗审批通道，需由上层宿主按策略显式授权调用。
  - URL 导入的 DNS 重绑定防护仍由上游 WeKnora 服务端协同保障。

## 面向系统的标准调用接口

### 环境与凭证注入

- `WEKNORA_BASE_URL`: WeKnora API 地址（默认 `http://localhost:8080/api/v1`）。
- `WEKNORA_ADMIN_API_KEY`: WeKnora API Key（必填，请求头 `X-API-Key`）。
- `WEKNORA_ADMIN_TENANT_ID`: 可选平台级租户 ID（请求头 `X-Tenant-ID`）。
- `WEKNORA_ADMIN_ALLOWED_KB_IDS`: 可选逗号分隔的知识库白名单 ID。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool weknora_kb_and_doc_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `weknora_kb_and_doc_ops`

List WeKnora knowledge bases, upload local files confined inside --data, import URLs (with private-IP SSRF guard), search chunks, and inspect document ingestion status.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"WeKnora API URL (or env WEKNORA_BASE_URL)"},"tenant_id":{"type":"string","description":"Optional X-Tenant-ID header"},"action":{"type":"string","enum":["list_knowledge_bases","list_documents","get_document","upload_file","import_url","search_chunks","list_chunks"]},"knowledge_base_id":{"type":"string"},"document_id":{"type":"string"},"file_path":{"type":"string","description":"Relative path inside --data for upload_file"},"url":{"type":"string"},"query":{"type":"string"},"allow_private_urls":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
