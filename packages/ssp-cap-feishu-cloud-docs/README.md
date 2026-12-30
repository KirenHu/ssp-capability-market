# 飞书云文档、电子表格与多维表格协同读写服务 (`ssp-cap-feishu-cloud-docs`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-feishu-cloud-docs`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向飞书与海外 Lark 开放平台的无头云文档、知识库节点、电子表格、多维表格协同读写及零依赖纯 JS PNG 柱状图生成服务。
- **适用边界**：支持可配置 Feishu/Lark 开放平台端点（默认 https://open.feishu.cn 或回环模拟地址）、tenant_access_token 自动换取与刷新、云文档块读写、多维表格记录读写及纯 JS PNG 图表渲染。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置卡片或 OAuth 浏览器登录流，需通过 FEISHU_APP_ID / FEISHU_APP_SECRET 注入自建应用凭据。
  - 纯 JS 柱状图内置 5x7 ASCII 位图字体，中文标题建议在文档段落文本中呈现。

## 面向系统的标准调用接口

### 环境与凭证注入

- `FEISHU_APP_ID` / `FEISHU_APP_SECRET`: 飞书/Lark 企业自建应用凭据（必填，不落盘）。
- `FEISHU_BASE_URL`: 可选开放平台基地址（默认 `https://open.feishu.cn`，海外 Lark 可设 `https://open.larksuite.com`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool feishu_docx_and_wiki_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `feishu_docx_and_wiki_ops`

Create or read Feishu/Lark cloud documents, append/update document blocks, resolve wiki nodes, and render inline PNG charts via pure-JS PNG encoder.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Feishu/Lark Open API origin (default https://open.feishu.cn or env FEISHU_BASE_URL)"},"action":{"type":"string","enum":["create_document","read_document","read_blocks","append_blocks","resolve_wiki_node","render_chart_png"]},"document_id":{"type":"string"},"title":{"type":"string"},"wiki_token":{"type":"string"},"blocks":{"type":"array","items":{"type":"object"}},"chart_spec":{"type":"object"},"out_png_path":{"type":"string","description":"Optional relative output path inside --data for render_chart_png"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### `feishu_bitable_ops`

Create Feishu Bitable apps, list tables/fields, and read or write structured records.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string"},"action":{"type":"string","enum":["list_tables","list_fields","read_records","write_record"]},"app_token":{"type":"string"},"table_id":{"type":"string"},"fields":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
