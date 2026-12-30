# 评标打分矩阵核验与围标串标信号筛查引擎 (`ssp-cap-bid-scoring-collusion-audit`)

## 1. 产品说明（Product Interface）

- **能力定位**：评标打分矩阵核验与围标串标信号筛查引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 audit_bid_scoring_matrix、screen_bid_collusion_signals 等确定性工具接口。
- **业务域**：`TRAVEL_EXPENSE_PROCUREMENT` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `audit_bid_scoring_matrix` | Audit a procurement bid-evaluation scoring matrix (CSV/TSV/JSON inside --data or inline text) against statutory PRC tendering rules (weight sum = 100%, price-weight band, objective vs subjective balance, arithmetic score recomputation). |
| `screen_bid_collusion_signals` | Screen multi-bidder submissions for quantitative bid-rigging / collusion signals (identical document author metadata, narrow price-clustering bands, identical error patterns) with whitespace and non-finite price guards. |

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
node bin/cli.mjs --tool audit_bid_scoring_matrix --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call audit_bid_scoring_matrix --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Pin ruleset to bundled `rules/tender-matrix.yaml`; resolve caller `material_path` strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/index.d.mts`, `rules/evidence/`, `host-plugin.patch.yml`, `locale/`, `docs/`, `samples/`, `icon.svg`, `CHANGELOG.md`, `README*.md`, `SECURITY.md`, `TROUBLESHOOTING.md`, `package.json`.
- CRITICAL DE-HOST SHIM in `lib/index.mjs:L4-5`: replace `host-runtime-sdk` (`defineTool`) and `@deepseek-ai/schemastery` (`Schema`) imports with a 12-line local zero-dep shim and explicitly export `{ parseMaterial, loadRulesetFile, runCheck, buildView, screenTenderCollusionSignals }`.
- ANTI-LEAK SCRUB in `lib/index.mjs:L2815` & `rules/tender-matrix.yaml:L32`: rename `name = 'upstream-module'` and `plugin: upstream-module` to `bid-scoring-collusion-audit`.
- HIGH DOMAIN BUG FIX in `lib/index.mjs:L2781,L2792` (`screenTenderCollusionSignals`): (1) `a.authorMetadata && b.authorMetadata && a.authorMetadata.trim() === b.authorMetadata.trim()` false-positives when two bidders both have whitespace-only `'   '` metadata -> require `a.authorMetadata.trim().length > 0`; (2) guard `Number.isFinite(priceA) && Number.isFinite(priceB) && priceA > 0 && priceB > 0` and `a.bidderId !== b.bidderId` before computing price ratio clustering.
- SECURITY FIX in `lib/index.mjs:L2830,L2853`: `resolvePackageFile` and `readMaterial` read arbitrary absolute filesystem paths; confine caller `file` strictly inside `--data` and pin default `rulesFile` strictly inside package `rules/tender-matrix.yaml`.
- [HIGH] lib/index.mjs:L2781,L2792: CONFIRMED LOGIC BUG: `screenTenderCollusionSignals` false-positives on whitespace-only `authorMetadata` (`'   '.trim() === ''.trim()`), and omits `Number.isFinite`/positive checks on `price` and distinct `bidderId` check.
- [HIGH] lib/index.mjs:L4-5,L2815,L2830,L2853 & rules/tender-matrix.yaml:L32: Imports `host-runtime-sdk` and `@deepseek-ai/schemastery`, embeds `upstream-module`, and accepts arbitrary absolute file paths without sandbox check.
