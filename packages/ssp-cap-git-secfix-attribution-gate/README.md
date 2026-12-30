# Git 安全修复归因验证与反敷衍（Anti-Bypass）代码门禁引擎 (`ssp-cap-git-secfix-attribution-gate`)

## 1. 产品说明（Product Interface）

- **能力定位**：Git 安全修复归因验证与反敷衍（Anti-Bypass）代码门禁引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 evaluate_secfix_gate、analyze_code_deps_and_coverage 等确定性工具接口。
- **业务域**：`SECURITY_SAST_SBOM_CRYPTO` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Git history attribution requires external `git` CLI (absent in minimal `Dockerfile.runner`); `deps`, `coverage`, and static `gate` checks run 100% pure JS offline, while `history` degrades gracefully to `UNMEASURED`.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `evaluate_secfix_gate` | Evaluate a security-fix contract and anti-bypass policy against target source files inside --data (verifying fix attribution, forbidden bypass suppressions, and contract obligations without executing untrusted shell commands). |
| `analyze_code_deps_and_coverage` | Build static dependency graph and test/fix coverage attribution facts for a codebase inside --data (pure JS, requires no git binary). |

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
node bin/cli.mjs --tool evaluate_secfix_gate --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call evaluate_secfix_gate --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `repo_dir`, `contract_path`, and optional `out_path` strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)`; always pass `--cwd <resolvedRepoDir>` and strip `--allow-exec`.
- **已落地的上游安全与逻辑修复**：
- Strip `__init__.py` (Hermes slash-command shim — service is 100% pure Node.js with zero Python/PyPI deps!), `plugin/`, `plugin.yaml`, `host-plugin.patch.yml`, `.agents/`, `.claude/`, `.cursor/`, `.github/`, `.opencode/`, `assets/`, `package.json`, `README.md`, `.extracted_ok`.
- CRITICAL SECURITY FIX in `src/gate.js` & `src/cli.js:L911`: (1) disable `--allow-exec` / reproduce-command execution (`execFile`) completely in the SSP wrapper so untrusted contract payloads can NEVER execute arbitrary OS commands; (2) confine `--cwd` and `--out` strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)` (upstream `src/cli.js:L911` wrote `--out` to arbitrary `path.resolve(flags.out)`).
- OFFLINE RUNNER COMPATIBILITY for `src/git.js` & `src/facts/history.js`: `Dockerfile.runner` does NOT install `git`. Pure-JS `deps`, `coverage`, and `gate` (static contract/AST/anti-bypass checks) work 100% offline with zero external binaries; `history`/`audit` gracefully report `UNMEASURED` (exit code 2) when `git` is absent — document `git` as optional host prerequisite for commit-history attribution in manifest.
- [CRITICAL] src/gate.js (`--verify` / `--allow-exec`) & src/cli.js:L911 (`--out`): `--allow-exec` runs arbitrary commands from contracts via `execFile`, and `--out` writes to arbitrary unvalidated `path.resolve(flags.out)`.
