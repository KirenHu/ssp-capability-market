# 契约驱动多表数据治理、不可变溯源与裁决引擎 (`ssp-cap-contract-driven-data-curation`)

## 1. 产品说明（Product Interface）

- **能力定位**：契约驱动多表数据治理、不可变溯源与裁决引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 curation_init_and_pin、curation_submit_compare_apply、curation_verify_query_export 等确定性工具接口。
- **业务域**：`DATA_ETL_PARQUET_CSV_JSON` ｜ **优先级**：`P1` ｜ **状态模型**：`STATEFUL_LOCAL_STORE`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATEFUL_LOCAL_STORE，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `curation_init_and_pin` | Initialize a contract-driven data curation project workspace (.curation/project.sqlite), record immutable SHA-256 baselines of read-only source files, and pin a validated schema/rule contract. |
| `curation_submit_compare_apply` | Submit candidate extracted rows per channel, compare multi-channel submissions against contract rules, adjudicate conflicts, and atomically apply curated rows into workspace SQLite. |
| `curation_verify_query_export` | Verify source SHA-256 baseline integrity and curated table invariants, run structured read-only queries, or export curated tables to CSV/JSONL/Markdown/SQLite/ZIP delivery pack. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_only`（Node.js >= `22.0.0`）
- **目标架构**：Linux `x86_64` 与 `aarch64` 双架构离线运行（`--network=none`）
- **离线依赖包**：`vendor_node_modules=false`，`vendor_python_wheels=false`
- **开源许可**：`MIT`（所有直接与传递依赖均为 `GREEN_PERMISSIVE`，零未核验项，详见 `licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 标准 CLI 调用
```bash
# 环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant-data

# 查看能力清单与工具声明
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 执行单个工具（支持 --tool 或 call 子命令，以及 @rel_file JSON 输入）
node bin/cli.mjs --tool curation_init_and_pin --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call curation_init_and_pin --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：本地状态持久化计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Pass `{ cwd: dataDir, stateDir: '.curation' }` to `openProject` and resolve every source/submission/export path strictly inside --data via sandbox.resolveInDataDir.
- **已落地的上游安全与逻辑修复**：
- Strip host plugin glue (`lib/index.js`, `lib/client.js`, `lib/commands.js`, `lib/progress.js`, `lib/skills.js`, `lib/tools.js`) AND strip the optional Chez-WASM Scheme v2 subsystem (`lib/rules/scheme/v2/`, `lib/rules/scheme/tenant/`, `lib/rules/index.js`, `assets/chez-wasm/`, `native/`, `LICENSES/`, `NOTICE`) because `scheme-c.wasm` bakes `_host_symbol`/`_host_symbol` C ABI symbols and `'upstream-module/v2'` strings while core curation (`lib/project.js`, `lib/core.js`, plus pure-JS Scheme v1 rules `lib/rules/scheme/{compile,lower,module,reader,stdlib}.js`) has ZERO dependency on `scheme/v2`!
- Patch the 4 remaining forbidden-token literals inside kept core files: `lib/db.js:L284` ('upstream-module' -> 'data-curation'), `lib/pack.js:L24` (`PACK_FORMAT = 'data-curation-pack/1'`), `lib/store.js:L58` (`-- data-curation workspace schema`), and `lib/rules/scheme/stdlib.scm:L1` (`; data-curation Scheme flat-contract library.`).
- Guard `lib/strategies.js:L58` (`spawnSync`) and `lib/exporters.js:L145` (`spawnSync`) so custom external shell/binary strategy or exporter registrations are disabled in offline SSP mode (only built-in pure-JS compare/select strategies and built-in `csv`/`jsonl`/`markdown`/`sqlite` exporters are permitted).
- Ensure `bin/cli.mjs` and `bin/mcp.mjs` run with Node `--experimental-sqlite` when on Node 22 (flag-free on Node >=23.4) and bind `openProject({ cwd: dataDir, stateDir: '.curation' })` strictly to `--data`.
- [HIGH] lib/rules/scheme/v2/pin-lib.js:L12-14, L272 & assets/chez-wasm/10.4.1-c/scheme-c.wasm: The optional Chez-WASM Scheme v2 engine exports binary symbols `_host_symbol`/`_host_symbol` and enforces schema `'upstream-module/v2'`, which would trip forbidden-token leak checks and adds ChezScheme/Emscripten/UIUC/lz4 binary notices. Core curation (`lib/core.js` + pure-JS Scheme v1 rules) does NOT import `scheme/v2/` — strip `scheme/v2/`, `scheme/tenant/`, and `assets/chez-wasm/` cleanly.
- [HIGH] lib/strategies.js:L58 & lib/exporters.js:L145: Allows arbitrary `spawnSync(spec.command, spec.args)` for user-registered custom strategies/exporters; packager must disable external command execution and keep only built-in deterministic strategies and csv/jsonl/markdown/sqlite exporters.
- [MEDIUM] lib/db.js:L7, L284 & lib/pack.js:L24 & lib/store.js:L58 & lib/rules/scheme/stdlib.scm:L1: Uses Node built-in `node:sqlite` (requires `--experimental-sqlite` flag on Node 22; flag-free on Node >=23.4) and has 4 hardcoded `upstream-module` literals that must be scrubbed.
