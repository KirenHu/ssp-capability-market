# 应收账款五档账龄分析与逾期敞口引擎 (`ssp-cap-ar-aging-analytics`)

## 1. 产品说明（Product Interface）

- **能力定位**：应收账款五档账龄分析与逾期敞口引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 ar_aging_analyze、ar_aging_export_csv 等确定性工具接口。
- **业务域**：`FINANCE_ACCOUNTING_AUDIT` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Single-currency ledger only (does not auto-convert mixed currencies; caller must normalize to base currency prior to ingestion). Document in manifest.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `ar_aging_analyze` | Ingest an accounts-receivable CSV ledger (exact integer-cent arithmetic) and compute 5-bucket aging exposure (current, 1-30d, 31-60d, 61-90d, 90+d), overdue ratio, and Top-N overdue customers as of a cutoff date. |
| `ar_aging_export_csv` | Export the computed AR aging summary (customer x 5 buckets) or invoice-level detail table as a formula-injection-safe CSV file inside --data. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_only`（Node.js >= `22.0.0`）
- **目标架构**：Linux `x86_64` 与 `aarch64` 双架构离线运行（`--network=none`）
- **离线依赖包**：`vendor_node_modules=false`，`vendor_python_wheels=false`
- **开源许可**：`Apache-2.0`（所有直接与传递依赖均为 `GREEN_PERMISSIVE`，零未核验项，详见 `licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 标准 CLI 调用
```bash
# 环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant-data

# 查看能力清单与工具声明
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 执行单个工具（支持 --tool 或 call 子命令，以及 @rel_file JSON 输入）
node bin/cli.mjs --tool ar_aging_analyze --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call ar_aging_analyze --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `csv_path` and optional `export_path` strictly inside --data via sandbox.resolveInDataDir (plus lib/core/safe-path.js realpath verification).
- **已落地的上游安全与逻辑修复**：
- Strip host-plugin host plugin folder lib/plugin/ (index.js & tools.js, which import host-runtime-sdk and hardcode $HOST_ENV_VAR / $HOST_ENV_VAR/upstream-module -> 0 runtime deps!).
- Wrap pure core ESM modules (`lib/core/source.js`, `ar.js`, `aging.js`, `export.js`, `safe-path.js`) directly in src/service.mjs, resolving input CSV and optional CSV export paths strictly inside --data via sandbox.resolveInDataDir.
