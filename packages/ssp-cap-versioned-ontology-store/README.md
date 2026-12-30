# 可演进企业语义本体库与受控知识图谱查询引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-versioned-ontology-store`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

基于 Node.js 22 内置 node:sqlite 的可演进企业语义本体库与受控只读知识图谱查询引擎，支持版本化术语/映射/约束/证据节点提交、发布、差异对比与回滚，并在独立超时隔离线程内对沙箱 SQLite/CSV/JSON 数据源执行严格只读 SQL 查询。

### 可用边界

适用于单租户 --data/store.db 本地本体知识库管理及 <= 32 MiB / 50,000 行的本地 SQLite/CSV/JSON 只读探索查询；写入类与多语句 SQL 均被强制拦截。

### 已知局限

- 依赖 Node.js 22 内置 node:sqlite（DatabaseSync），在部分 Node 22 小版本上可能需要 --experimental-sqlite 标志（Node 22.13+ 默认启用）。
- 单次只读查询默认上限 100 行、单单元格截断 2000 字符、默认超时 5000ms（超时后强制终止工作线程）。

### 上游缺陷修复与安全加固

1. 修复 lib/query-worker.js 直接调用 Node 24 才有的方法 source.db.setAuthorizer() 导致 Node 22 运行必现 TypeError 崩溃的致命兼容性缺陷：改用能力检测 + PRAGMA query_only = ON + 工作线程内二次只读 SQL 关键字/多语句阻断校验。
2. 修复 lib/source.js 允许打开磁盘任意路径的越界缺陷，强制将数据源路径与 store.db 严格限定在 --data 沙箱内并剥离旧宿主默认路径模块。

---

## 系统接口说明

### 暴露工具列表

- `commit_ontology_draft`：Create or evolve a versioned enterprise semantic ontology draft in the tenant-isolated SQLite store (`--data/store.db`) with validated typed nodes (`term`, `mapping`, `constraint`, `evidence`), typed edges, and optional publish/revert lifecycle.
- `resolve_and_search_ontology`：Search and resolve business terms, column mappings, constraints, and lineage edges from the active (or specified) ontology version in `--data/store.db`.
- `query_data_source_readonly`：Execute a single read-only SQL `SELECT`/`WITH` query in an isolated timeout-bounded worker thread against a sandboxed `.sqlite`/`.csv`/`.json` dataset inside `--data` (enforcing `PRAGMA query_only = ON`, row limit, and cell truncation).

### 多租户隔离与安全契约

- 带本地 SQLite 状态库（--data/store.db）的多租户隔离服务，所有查询数据源与本体数据库均严格限定在 --data 沙箱内，绝不回退至用户主目录。
- 所有读写路径必须落在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内；越界相对路径（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接统一返回 `E_SANDBOX_VIOLATION`。

### CLI 接口

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 输出完整能力清单
node bin/cli.mjs --manifest

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 调用指定工具
node bin/cli.mjs --tool commit_ontology_draft --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
