# ClickHouse OLAP 实时数仓只读分析与表诊断服务 (`ssp-cap-clickhouse-olap-query`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-clickhouse-olap-query`
- **业务域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 ClickHouse HTTP 接口的无头只读 OLAP 分析、库表元数据探查与防注入 SQL 护栏查询服务。
- **适用边界**：支持连通性探活、库表与字段结构查询、带单语句只读/禁外部表函数（url/file/s3）校验的 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 查询及行数上限保护。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 严格只读模式：禁止 INSERT/UPDATE/DELETE/DROP/ALTER/SYSTEM、多语句堆叠及默认外部表函数。
  - 已彻底清除上游默认写死的演示服务器地址，调用前必须显式配置 CLICKHOUSE_URL（或传入 url）。

## 面向系统的标准调用接口

### 环境与凭证注入

- `CLICKHOUSE_URL`: ClickHouse HTTP(S) 接口地址（必填，如 `http://127.0.0.1:8123` 或 `https://ch.corp.example:8443`；亦支持 `CLICKHOUSE_HOST` + `CLICKHOUSE_PORT`）。
- `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` / `CLICKHOUSE_DATABASE`: 数据库只读账号、密码与默认库名（不落盘）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool clickhouse_readonly_olap_query --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `clickhouse_readonly_olap_query`

Ping ClickHouse, list databases/tables, describe schemas, and execute SQL-guarded read-only OLAP queries with hard row and timeout caps.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"url":{"type":"string","description":"ClickHouse HTTP(S) URL (or env CLICKHOUSE_URL)"},"database":{"type":"string","default":"default"},"action":{"type":"string","enum":["ping","list_databases","list_tables","describe_table","query_readonly"]},"table":{"type":"string"},"sql":{"type":"string"},"max_rows":{"type":"integer","minimum":1,"maximum":10000,"default":200}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","boolean"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
