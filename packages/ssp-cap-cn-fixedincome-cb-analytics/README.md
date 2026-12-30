# 债券与可转债 YTM/久期/条款触发定价分析引擎 (`ssp-cap-cn-fixedincome-cb-analytics`)

## 1. 产品说明（Product Interface）

- **能力定位**：债券与可转债 YTM/久期/条款触发定价分析引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 cb_analytics、cb_lookup_and_screen、bond_ytm_and_risk_metrics 等确定性工具接口。
- **业务域**：`FINANCE_ACCOUNTING_AUDIT` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- `Math.max(1, Math.round(years))` rounds fractional remaining years to whole integers (distorting sub-year YTM/duration); `data/cb_seed.json` is static reference terms only — real-time prices & adjusted conversion prices must be passed explicitly.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `cb_analytics` | Compute convertible bond conversion ratio, conversion value, conversion premium rate, double-low index, pure-bond floor value, YTM, and downward-revision/call/put clause trigger flags. |
| `cb_lookup_and_screen` | Look up a convertible bond by code/name or screen reference seed convertible bonds by max conversion premium, max price, min YTM, and downward-revision trigger status. |
| `bond_ytm_and_risk_metrics` | Build annual bond cashflow schedules, solve Yield-to-Maturity (YTM), and calculate Macaulay duration, modified duration, DV01, and convexity. |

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
node bin/cli.mjs --tool cb_analytics --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call cb_analytics --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Default to read-only bundled `data/cb_seed.json`; if caller supplies `seed_path`, resolve strictly inside --data via sandbox.resolveInDataDir.
- **已落地的上游安全与逻辑修复**：
- Strip `_selftest.py` (Windows dev test script containing forbidden hardcoded path `C:\Users\helib\.local-dev\...`) and `host-plugin.patch.yml` -> 100% zero-dependency `node_only`!
- Refactor `fixedincome-mcp-server.mjs` into an importable pure core module (removing the top-level stdin loop and forbidden `serverInfo.name = 'upstream-module'` at L369 & L1 comment) consumed by SSP's standard `bin/cli.mjs` & `bin/mcp.mjs`.
- FIX 4 CONFIRMED REAL UPSTREAM FINANCIAL BUGS in `fixedincome-mcp-server.mjs`: (1) `bondMetrics`/`riskMetrics` (L54-67, L215-229) MUST reject `price <= 0` or `y <= -1` (currently divides by 0 -> `Infinity`/`NaN`); (2) `solveYTM` (L34-51) MUST verify residual convergence `Math.abs(f) < 1e-5` and fall back to bisection or throw explicit non-convergence error instead of silently returning `-99.99%`; (3) `cbAnalytics` (L136) MUST guard `conversion_value > 0` (using unrounded `cv` for premium calculation) to avoid penny-stock division-by-zero; (4) `buildCashflows` (L20-31) MUST reject empty/non-numeric `couponRates` and warn/handle sub-year maturities cleanly.
- Allow optional custom `seed_path` resolved strictly inside --data (defaulting to bundled read-only `data/cb_seed.json`).
- [CRITICAL] fixedincome-mcp-server.mjs:L34-67, L136, L215-229: CONFIRMED REAL UPSTREAM FINANCIAL BUGS: (1) `bondMetrics`/`riskMetrics` never checks `price > 0` or `y > -1`, producing `Infinity`/`NaN`; (2) `solveYTM` clamps `y <= -0.9999` and exits without residual check, silently emitting `-99.99%` on non-convergent Newton steps; (3) `cbAnalytics` divides by `r2`-rounded `conversion_value` (div-by-zero when `< 0.005`).
- [HIGH] _selftest.py:L5 & fixedincome-mcp-server.mjs:L369: `_selftest.py` hardcodes a Windows `.local-dev` path and L369 hardcodes `upstream-module` (both forbidden tokens!). Strip `_selftest.py` and replace MCP layer with SSP standard harness.
