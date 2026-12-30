# Python 工程 AST 反向导入依赖图与 Pytest 精准回归选测引擎 (`ssp-cap-python-pytest-impact`)

## 1. 产品说明（Product Interface）

- **能力定位**：Python 工程 AST 反向导入依赖图与 Pytest 精准回归选测引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 pytest_impact_analyze、pytest_impact_query 等确定性工具接口。
- **业务域**：`CODE_AST_LINT_QUALITY` ｜ **优先级**：`P1` ｜ **状态模型**：`STATEFUL_LOCAL_STORE`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATEFUL_LOCAL_STORE，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Requires Python >=3.11 (for stdlib `tomllib`); dynamic string `importlib.import_module(...)` imports cannot be statically resolved and are surfaced in `unresolved`.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `pytest_impact_analyze` | Analyze a Python repository via static AST import graphs (never importing or executing project code) to select impacted pytest files for given changed files or git base ref. |
| `pytest_impact_query` | Query the static AST reverse-import graph to explain which tests depend on a specific Python source file or module and inspect cache status. |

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
node bin/cli.mjs --tool pytest_impact_analyze --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call pytest_impact_analyze --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：本地状态持久化计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `repo_dir` via sandbox.resolveInDataDir(dataDir, repo_dir), bind `cacheDir = path.join(dataDir, '.impact_cache')`, and disallow `~` or external paths before invoking `lib/runner.js::runBridge`.
- **已落地的上游安全与逻辑修复**：
- Strip host-plugin adapter index.js (which imports host-runtime-sdk and @deepseek-ai/schemastery) and bin/upstream-module.mjs (forbidden filename/env token).
- Patch lib/runner.js:L4, L22-23, L186 to replace env var `HOST_ENV_VAR` with host-neutral `SSP_PYTHON_BIN`.
- Scrub 'upstream-module' / 'upstream host' docstring mentions in python/test_impact/__init__.py:L1, cli.py:L1, errors.py:L4, and report.py:L1.
- In src/service.mjs, ALWAYS pass explicit sandbox-validated `repo` and `cacheDir = path.join(dataDir, '.impact_cache')` into `lib/runner.js::runBridge` so python/test_impact/cli.py never expands `~` or writes cache outside --data.
- [HIGH] python/test_impact/cli.py:L105-313 & lib/runner.js:L22, L186: `cli.py` expands `~` via `Path(...).expanduser().resolve()` with no workspace confinement, and `lib/runner.js` reads forbidden env var `HOST_ENV_VAR`.
