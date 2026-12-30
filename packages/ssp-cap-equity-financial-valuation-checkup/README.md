# 上市公司财务健康度与估值分位离线体检引擎 (`ssp-cap-equity-financial-valuation-checkup`)

## 1. 产品说明（Product Interface）

- **能力定位**：上市公司财务健康度与估值分位离线体检引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 equity_financial_checkup、equity_valuation_percentile、equity_valuation_to_contract 等确定性工具接口。
- **业务域**：`FINANCE_ACCOUNTING_AUDIT` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 100% offline calculation engine — does not fetch live market data; caller provides canonical JSON/CSV exported from licensed institutional data feeds.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `equity_financial_checkup` | Compute offline corporate financial health indicators, red-flag anomalies, and optional peer percentile scores from canonical financial statement JSON, outputting structured JSON and optional escaped HTML report. |
| `equity_valuation_percentile` | Compute historical PE-TTM / PB-MRQ / PS-TTM valuation percentiles and regime diagnostics from offline historical valuation JSON/CSV inside --data. |
| `equity_valuation_to_contract` | Normalize raw broker/market-data CSV exports (Chinese or English headers) into the canonical valuation percentile JSON contract, rejecting unmodeled OHLCV columns explicitly. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_and_python`（Node.js >= `22.0.0`，Python >= `3.11.0`）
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
node bin/cli.mjs --tool equity_financial_checkup --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call equity_financial_checkup --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `data_path`, optional `peers_path`, and `out_dir` strictly inside --data via sandbox.resolveInDataDir before invoking `python3 -B`.
- **已落地的上游安全与逻辑修复**：
- Strip host-plugin entry index.js (which writes to `$HOST_ENV_VAR` / `~/.upstream host`), host Python runner lib/python.js (which expands `~` and writes to `os.tmpdir()`), check.py, sync_assets.py, skills/, storefront/, and test/.
- CRITICAL SECURITY FIX: Patch `assets/financial/scripts/checkup.py:L47` and `assets/valuation/scripts/checkup.py:L41` where output filenames are interpolated directly from untrusted input JSON (`f"{result['code'].replace('.', '_')}_{result['report_date'].replace('-', '')}"`). Sanitize `code` and `report_date`/`trade_date` strictly to `[^A-Za-z0-9_-]` -> `_` and assert the final resolved JSON/HTML path stays inside `os.path.realpath(out_dir)`!
- Invoke the pure stdlib Python scripts (`assets/financial/scripts/checkup.py`, `assets/valuation/scripts/checkup.py`, `assets/valuation/scripts/to_contract.py`) via `python3 -B` with all input/peers/output paths validated strictly inside --data.
- [CRITICAL] assets/financial/scripts/checkup.py:L47 & assets/valuation/scripts/checkup.py:L41: CONFIRMED REAL UPSTREAM SECURITY BUG: Both scripts build output file paths as `os.path.join(out_dir, f"{result['code'].replace('.', '_')}_{result['report_date'].replace('-', '')}.json")` with ZERO sanitization of `/` or `..` inside `code`/`report_date`/`trade_date`, allowing arbitrary file overwrite outside `out_dir` from untrusted JSON!
