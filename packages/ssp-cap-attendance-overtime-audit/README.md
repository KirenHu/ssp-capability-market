# 考勤打卡与法定加班工时合规核对引擎 (`ssp-cap-attendance-overtime-audit`)

## 1. 产品说明（Product Interface）

- **能力定位**：考勤打卡与法定加班工时合规核对引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 audit_attendance_overtime、check_statutory_overtime_cap 等确定性工具接口。
- **业务域**：`HR_RECRUIT_PAYROLL_OA` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Classifies rest days purely by Saturday/Sunday without a built-in PRC State Council statutory holiday / make-up workday (调休) calendar unless caller supplies explicit holiday overrides.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `audit_attendance_overtime` | Ingest employee punch-card CSV/TSV logs from --data or inline text and audit statutory PRC Labor Law Art. 41/44 overtime limits (daily > 3h, monthly > 36h), missing clock-ins/outs, and rest-day/holiday overtime buckets. |
| `check_statutory_overtime_cap` | Evaluate a single employee or batch of monthly/daily overtime minute totals against PRC Labor Law Art. 41 statutory ceilings (3h/day, 36h/month) and return deterministic compliance status. |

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
node bin/cli.mjs --tool audit_attendance_overtime --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call audit_attendance_overtime --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `csv_path` and optional `export_dir` strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)`; default `export_dir` to `path.join(dataDir, 'exports')` and reject any symlink or path escaping `--data`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/plugin/` (host-plugin host plugin, `host-runtime-sdk`, `@deepseek-ai/schemastery`), `*.d.ts`, `host-plugin.patch.yml`, `locale/`, `docs/`, `samples/`, `THIRD-PARTY-NOTICES`; import core functions directly from `lib/core/ingest.js`, `lib/core/check.js`, `lib/core/export.js`, `lib/core/source.js`, and `lib/v2-compliance-v2.js`.
- SECURITY FIX in `lib/core/safe-path.js`: `ensureInside(baseDir, candidate)` calls `realpath(baseDir)` but does NOT `lstat` target or intermediate symlinks before `writeFile` in `lib/core/export.js`. Patch `lib/core/safe-path.js` to reject any symlink component via `lstat` on existing target/parent and verify `realpath` containment under `--data`.
- SANDBOX FIX in `lib/core/source.js`: `readAttendanceSource(filePath)` accepts arbitrary paths without root containment; wrap all file reads (`csv_path`, `out_dir`) through `sandbox.resolveInDataDir(dataDir, p)` in `src/service.mjs`.
- Preserve upstream Apache-2.0 `LICENSE` and `NOTICE` under `licenses/` (never expose upstream package name from `NOTICE` in runtime tool responses).
- [HIGH] lib/core/safe-path.js: `ensureInside` resolves `realpath(baseDir)` but only `path.resolve`s the candidate without `lstat` checking the target file, so a pre-existing symlink inside `exportsDir` pointing outside `--data` can be overwritten on `writeFile`.
- [MEDIUM] lib/core/source.js::readAttendanceSource: Reads any caller-supplied file path with no workspace/data-dir root boundary check.
