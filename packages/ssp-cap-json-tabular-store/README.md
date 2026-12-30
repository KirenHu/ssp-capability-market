# 轻量结构化多维表与嵌入式关系查询引擎

- **SSP 服务编号**：`ssp-cap-json-tabular-store`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`DATA_ETL_PARQUET_CSV_JSON` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

零外部依赖的轻量结构化多维表与嵌入式关系查询引擎：支持将 CSV/JSON 离线导入为租户隔离的原子 JSONL+Catalog 数据表，采用保守类型推断（保留前导零、千分位字符串与非法日期原值），提供无需 SQL 的结构化查询、分组聚合、inner/left 多表连接及防公式注入 CSV/JSON/Markdown 导出。

### 核心能力亮点

1. 保守类型入库（`tabular_store_ingest`）：前导零编码（如 `00701`）、千分位文本（`1,234`）、不存在日期（`2026-02-31`）与混合类型列均如实保留，绝不静默失真。
2. 结构化查询与聚合（`tabular_store_query`）：支持确定性筛选、排序与分组聚合（count/sum/avg/min/max），非法操作符与字符串求和严格报错。
3. 多表连接与安全导出（`tabular_store_join_and_export`）：支持 inner/left 连接与键类型不一致诊断，导出 CSV 自动中和公式注入。

### 适用边界与已知局限

- **适用边界**：适用于千行至数十万行级别的本地离线表格数据治理与关系分析；遵循 RFC 4180 UTF-8 CSV，不支持 SQL 解析、合并单元格与 Excel 公式计算。
- 不解析 SQL 语法，不支持的筛选操作符明确抛出 unsupported_op 而不静默忽略。
- 聚合遇到空集（n=0）时返回 null 而非伪造 0；对字符串列执行 sum/avg 明确拒绝。
- CSV 读取默认按 UTF-8 编码，不猜测 GBK/Shift-JIS。

### 上游修复与安全加固

1. 移除上游宿主适配插件与内置 CLI，清理 lib/nocode.mjs、lib/store.mjs、lib/format.mjs 中的宿主品牌标识与家目录提示。
2. 修复 lib/csv.mjs::toCsv 缺少电子表格公式注入防护的问题，对 =/+/@/非数值- 开头的单元格自动前置单引号中和。
3. 强制将表库目录绑定至 <tenant_data_dir>/tables_db，所有源数据与导出路径均经 --data 沙箱校验。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态本地存储服务，所有表库文件（catalog.json 与 tables/*.jsonl）严格原子写入 --data/tables_db，所有导入与导出路径强制校验沙箱边界与表名合法性。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `tabular_store_ingest` | Ingest a CSV or JSON file into a typed tenant-isolated JSONL+catalog table with conservative type inference (preserving leading zeros, formatted codes, and mixed columns honestly). |
| `tabular_store_query` | Run structured JSON queries (select, where operators, orderBy, limit) or group-by aggregations (count, sum, avg, min, max) over an ingested table without SQL. |
| `tabular_store_join_and_export` | Perform inner or left joins across two tenant tables (with explicit key type-mismatch diagnostics) or export table/query results to CSV/JSON/Markdown inside --data. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool tabular_store_ingest --data /path/to/tenant_data --input '{"table":"orders","source_path":"orders.csv"}'
node bin/cli.mjs --tool tabular_store_query --data /path/to/tenant_data --input '{"action":"aggregate","table":"orders","group_by":["region"],"metrics":[{"op":"sum","field":"amount"}]}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
