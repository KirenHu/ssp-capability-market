# 工程进度款申报与合同 BOQ 基线核对引擎 (`ssp-cap-construction-progress-pay-audit`)

## 1. 产品说明（Product Interface）

- **能力定位**：工程进度款申报与合同 BOQ 基线核对引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 audit_progress_payment_claim、compute_retention_deduction 等确定性工具接口。
- **业务域**：`MANUFACTURING_SCM_LOGISTICS_ERP` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `audit_progress_payment_claim` | Audit a construction progress payment declaration against contract Bill of Quantities (BOQ) baseline CSVs/records for over-billing, unit-price drift, cumulative quantity >100%, and retention/advance-offset math. |
| `compute_retention_deduction` | Compute exact integer-cent construction quality retention deduction and net payable amount for a current period certified claim (supporting positive claims and negative credit adjustments). |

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
node bin/cli.mjs --tool audit_progress_payment_claim --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call audit_progress_payment_claim --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Expose pure stateless tools accepting `boq_csv_path`/`boq_csv_text` and `claim_csv_path`/`claim_csv_text`, resolving all file paths strictly within `--data` via `sandbox.resolveInDataDir(dataDir, p)`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/plugin/` (host-plugin host adapter, in-memory `batch_id` session Map, `@deepseek-ai/*`), `*.d.ts`, `host-plugin.patch.yml`, `locale/`, `docs/`, `samples/`.
- ANTI-LEAK SCRUB in `lib/core/errors.js:L28`: replace hardcoded host path reference `$HOST_ENV_VAR/upstream-module` with neutral `--data` directory message.
- NUMERIC BUG FIX in `lib/v2-domain-ops.js:L1-9`: validate numeric string syntax via regex BEFORE `BigInt()` (prevents unhandled `SyntaxError` on `'abc'`), reject or half-up round >2 decimal places, and fix negative `current` rounding in `(current * BigInt(bps) + 5000n) / 10000n` (use sign-aware half-up rounding).
- SECURITY FIX in `lib/core/safe-path.js`: add `lstat`/`realpath` symlink validation on target files inside `--data`.
- [HIGH] lib/v2-domain-ops.js:L1-9: `parseCents` calls `BigInt()` without prior regex validation (unhandled `SyntaxError` on invalid input), silently truncates >2 decimal places, and `(current * BigInt(bps) + 5000n) / 10000n` biases rounding on negative credit adjustments.
- [MEDIUM] lib/core/errors.js:L28: Error message leaks host path `$HOST_ENV_VAR/upstream-module`.
- [HIGH] lib/core/safe-path.js: Missing target-file `lstat` symlink escape check.
