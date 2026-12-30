# Notion 企业知识库同步与全文检索服务 (`ssp-cap-notion-workspace-knowledge-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-notion-workspace-knowledge-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 Notion 企业工作区的只读知识库增量同步、Node 22 原生 SQLite FTS5 全文/CJK 二元组检索、HMAC 令牌轮换租户隔离与分页阅读服务。
- **适用边界**：基于官方 @notionhq/client 与 Node 22 node:sqlite，默认强制远端 HTTPS 并允许回环模拟测试，同步原子提交且在令牌变更时自动拒绝跨租户索引泄露。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 只读同步与本地 FTS5 检索，不包含 Notion 页面写入或评论修改。
  - 同步时必须提供 NOTION_API_KEY 与目标 root_pages（或环境变量 NOTION_ROOT_PAGES）。

## 面向系统的标准调用接口

### 环境与凭证注入

- `NOTION_API_KEY`: Notion Integration Token（必填，用于同步与 HMAC 索引绑定校验）。
- `NOTION_API_BASE`: 可选 Notion API Origin（默认 `https://api.notion.com`）。
- `NOTION_ROOT_PAGES`: 可选逗号分隔的根页面 ID 列表。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool notion_knowledge_sync_and_search --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `notion_knowledge_sync_and_search`

Synchronize Notion workspace pages into a tenant-isolated Node 22 SQLite FTS5 index inside --data, inspect index sync status, run BM25/FTS full-text search, and read indexed page Markdown.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Notion API base URL (default https://api.notion.com or env NOTION_API_BASE)"},"action":{"type":"string","enum":["sync","status","search","read"]},"full":{"type":"boolean","default":false},"query":{"type":"string"},"page_id":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":50,"default":10},"max_chars":{"type":"integer","minimum":100,"maximum":200000,"default":20000}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
