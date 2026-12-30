# 数据库 Schema 解析、ER 血缘图谱与迁移风险审计引擎

- **SSP 服务编号**：`ssp-cap-schema-er-migration-audit`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（内嵌 `libpg-query.wasm` 与 Node 内置 `node:sqlite`，零桌面 GUI/Web 服务、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（含全部 17 个内嵌开源依赖的逐份原始许可文本，详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **多方言 Schema 解析与 ER 图谱生成（`inspect_schema_er`）**：离线读取 SQLite/PostgreSQL/MySQL DDL（`.sql`）、Prisma（`.prisma`）与 Drizzle ORM（`.ts`）定义，提取表结构、主键、索引与外键血缘关系，输出结构化 JSON 或 Mermaid `erDiagram`。
2. **PostgreSQL WASM 迁移风险门禁审计（`audit_sql_migration`）**：通过同目录内嵌的 `libpg-query.wasm` 在离线双架构 Linux 下精准解析 SQL 迁移脚本，输出 `0..100` 安全评分，识别删表/删列、无默认值 `ADD COLUMN ... NOT NULL`、无 `CONCURRENTLY` 锁表建索引与语法错误，并提供零停机改写 SQL 及 Expand-and-Contract 迁移步骤。
3. **纯内存 SQLite 回滚试跑沙箱（`dryrun_sql_sandbox`）**：基于 Node.js 内置 `node:sqlite` 在 `:memory:` 中构建 Schema、按外键顺序生成合成数据并在 SAVEPOINT 事务内试跑候选 SQL，执行结束后自动回滚，硬拒绝 `ATTACH DATABASE` 等磁盘逃逸语句，返回执行计划、全表扫描告警与行级 Diff。
4. **外键拓扑序合成测试数据生成（`seed_synthetic_data`）**：按表间外键依赖拓扑顺序生成 JSON 或 `INSERT` SQL 测试样本，对循环外键关系安全收敛不死循环。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 仅暴露离线无头命令（`inspect`、`audit`、`dryrun`、`seed`），绝不启动 Web Studio（`serve`/`open`）或写入宿主机插件目录（`install`/`uninstall`）。
- 每次调用均强制将子进程 `HOME`、`YUNFAN_HOME`、`SCHEMADOCK_HOME` 覆盖至单租户 `--data <tenant_dir>` 目录并设置 `DO_NOT_TRACK=1`，宿主机 `~/.schemadock` 零写入。
- 所有文件路径与目录参数经 `sandbox.mjs` 强制拦截相对穿越（`../../etc/passwd`）、越界绝对路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### CLI 调用

```bash
# 运行环境、WASM 共址、node:sqlite 与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 解析 Schema 生成 ER JSON 或 Mermaid 图
node bin/cli.mjs --tool inspect_schema_er --data /path/to/tenant_data \
  --input '{"file_path":"db/schema.sql","format":"json"}'

# 审计 PostgreSQL 迁移风险
node bin/cli.mjs --tool audit_sql_migration --data /path/to/tenant_data \
  --input '{"migration_sql":"DROP TABLE users CASCADE; CREATE INDEX idx ON orders(x);","dialect":"postgres","locale":"zh"}'

# 内存 SQLite 沙箱试跑 DML
node bin/cli.mjs --tool dryrun_sql_sandbox --data /path/to/tenant_data \
  --input '{"candidate_sql":"DELETE FROM orders;","schema_path":"db/schema.sql","rows":3}'

# 生成合成测试数据
node bin/cli.mjs --tool seed_synthetic_data --data /path/to/tenant_data \
  --input '{"file_path":"db/schema.sql","rows":3,"format":"json"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：
  - **上游免费额度说明**：上游引擎在单个 `SCHEMADOCK_HOME` 状态下对 `dryrun` 与 `seed` 共享 **3 份不同 Schema** 的免费额度（重复执行或修改同一 Schema 不重复计次，超出 3 份不同 Schema 需上游 Pro 许可）；`inspect` 与 `audit` 为无限制免费能力。
  - `dryrun` 仅在纯内存 SQLite 沙箱中执行，PostgreSQL/MySQL 专有扩展语句将以兼容子集执行或显式返回错误。
- **上游修复**：
  1. 严格保持 `src/core/bin/schemadock.cjs` 与 `src/core/bin/libpg-query.wasm` 同目录部署，剥离 Web UI 与宿主机安装模块。
  2. 清除内嵌产物中未启用宿主机安装分支的外部宿主名称残留，并补齐全部 17 个内嵌依赖的逐份原始许可文件与合规清单。
  3. 强制通过环境变量隔离 `HOME`/`YUNFAN_HOME`/`SCHEMADOCK_HOME` 到 `--data` 沙箱目录，叠加路径穿越与符号链接硬拦截。
