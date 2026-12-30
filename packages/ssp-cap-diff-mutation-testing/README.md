# Git 变更范围精准变异测试（Mutation Testing）质量门禁引擎 (`ssp-cap-diff-mutation-testing`)

## 1. 产品说明（Product Interface）

- **能力定位**：Git 变更范围精准变异测试（Mutation Testing）质量门禁引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 mutation_list_mutants、mutation_slop_audit、mutation_run_gate、mutation_history 等确定性工具接口。
- **业务域**：`CODE_AST_LINT_QUALITY` ｜ **优先级**：`P1` ｜ **状态模型**：`STATEFUL_LOCAL_STORE`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATEFUL_LOCAL_STORE，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `mutation_list_mutants` | Dry-run preview of all deterministic diff-scoped mutants (arithmetic, boundary, logical, return, conditional) on changed lines or specified files without executing tests. |
| `mutation_slop_audit` | Run static fake-test and code-slop audit across changed or specified source/test files (zero-assertion tests, tautology assertions, empty catch blocks, unsafe eval/secrets). |
| `mutation_run_gate` | Execute diff-scoped mutation testing in isolated copies of the repository using a shell-free test command, persist the run receipt, and evaluate the quality gate score. |
| `mutation_history` | Query past diff-scoped mutation testing runs stored in the tenant's isolated history ledger. |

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
node bin/cli.mjs --tool mutation_list_mutants --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call mutation_list_mutants --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：本地状态持久化计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Inject `storeDir = path.join(dataDir, '.mutation_history')` and `sandboxBaseDir = path.join(dataDir, '.tmp-mutants')`; resolve `repo_dir` and explicit `files[]` strictly inside --data.
- **已落地的上游安全与逻辑修复**：
- Strip src/upstream host/ (host-plugin adapter), src/ui/ (127.0.0.1 HTTP dashboard server), src/cli/ (includes 'upstream host NATIVE PLUGIN' help text & os.tmpdir demo), src/mcp/, src/index.js, and bin/diffbite.js.
- Instantiate `new DiffBiteEngine({ store: new HistoryStore({ storeDir: path.join(dataDir, '.mutation_history') }) })` in src/service.mjs so src/core/store.js:L16 never falls back to `join(homedir(), '.diffbite')`.
- Patch src/core/runner.js:L24, L230, L346 to create isolated mutant sandboxes under `path.join(dataDir, '.tmp-mutants')` instead of `os.tmpdir()` (guaranteeing zero writes outside --data).
- Scrub 'upstream host' comment mention in src/core/exec.js:L8 and enforce sandbox.resolveInDataDir(dataDir, cwd) on every tool call; reject Windows cmd.exe fallback / shell metacharacters in test_cmd.
- [HIGH] src/core/store.js:L16 & src/core/runner.js:L24: `HistoryStore` falls back to `~/.diffbite` and `runner.js` creates temporary mutant repository copies in `os.tmpdir()` instead of inside tenant `--data`.
- [MEDIUM] src/ui/server.js & src/upstream host/plugin.js: Upstream re-exports an HTTP dashboard server (`startDashboard`) and host-plugin plugin from `src/index.js`; packager must strip both directories and import `src/core/*` directly.
