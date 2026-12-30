# 软著登记鉴别材料自动排页打包引擎 (`ssp-cap-cn-softcopyright-packager`)

## 1. 产品说明（Product Interface）

- **能力定位**：软著登记鉴别材料自动排页打包引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 extract_copyright_source_code、generate_copyright_manual_docx、generate_copyright_application_info 等确定性工具接口。
- **业务域**：`LEGAL_CONTRACT_COMPLIANCE` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `extract_copyright_source_code` | Scan a software source directory inside --data, strip comments/blanks per CPCC rules, and extract front-30 + back-30 pages (50 lines/page) of registration source code into a formatted .docx document. |
| `generate_copyright_manual_docx` | Build a CPCC-compliant software user manual .docx from structured sections and optional sandboxed screenshot images inside --data. |
| `generate_copyright_application_info` | Generate a CPCC software copyright registration application-info .docx summary sheet from structured metadata inside --data. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_and_python`（Node.js >= `22.0.0`，Python >= `3.11.0`）
- **目标架构**：Linux `x86_64` 与 `aarch64` 双架构离线运行（`--network=none`）
- **离线依赖包**：`vendor_node_modules=false`，`vendor_python_wheels=true`
- **开源许可**：`MIT`（所有直接与传递依赖均为 `GREEN_PERMISSIVE`，零未核验项，详见 `licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 标准 CLI 调用
```bash
# 环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant-data

# 查看能力清单与工具声明
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 执行单个工具（支持 --tool 或 call 子命令，以及 @rel_file JSON 输入）
node bin/cli.mjs --tool extract_copyright_source_code --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call extract_copyright_source_code --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `source_dir`, `out_dir`, `spec_json`, and every image path inside `--data` via `sandbox.resolveInDataDir`, pass `--base-dir <dataDir>` and `HOME=<dataDir>` to vendored Python `.venv/bin/python3`, and block any path or symlink escaping `--data`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/index.js`, `lib/tools.js`, `lib/screens.js` (headless Chrome spawner + `HOST_ENV_VAR`), `host-plugin.patch.yml`, `CHANGELOG.md`, `README.md`, `package.json`, `.done`.
- CRITICAL IMPORT CLOSURE FIX in `lib/pack.js:L9`: `lib/pack.js` statically imports `{ renderScreens } from './screens.js'`. Remove that import and the browser-screenshot branch completely (headless Chrome is not present in offline runner; callers supply static screenshots inside `--data` if desired), and replace default `outRoot = path.resolve('./copyright-out')` (`L125`) with mandatory sandboxed `--data` output dir.
- CRITICAL PROTOCOL & ENV SCRUB in `lib/pyrun.js:L7-8` and ALL 4 Python scripts (`lib/python/applyinfo.py:L388`, `codeextract.py:L315`, `manualgen.py:L488`, `srcgen.py:L277`): replace `HOST_ENV_VAR` with `SSP_VENV_PYTHON` (pointing to vendored `.venv/bin/python3`) and replace IPC stdout marker `##HOST_ENV_VAR##` with `##SSP_JSON##` across both JS and Python.
- CRITICAL SECURITY FIX in `lib/python/manualgen.py:L472`, `srcgen.py:L254`, `applyinfo.py:L379`, `codeextract.py:L307`: `manualgen.py:L472` opens `Path(image).expanduser()` with ZERO base-directory containment (arbitrary local file read/embedding via `../../` or `/etc/...` or `~/`). Add mandatory `--base-dir` (pinned to `--data`) across all 4 Python scripts and enforce `resolved.is_relative_to(base_dir.resolve())` with `os.path.islink`/symlink-escape rejection on every source dir, image path, and output `.docx` path.
- [CRITICAL] lib/python/manualgen.py:L472 (also srcgen.py:L254, applyinfo.py:L379, codeextract.py:L307): CONFIRMED SECURITY BUG: `Path(image).expanduser()` opens caller-supplied image paths with ZERO base-dir containment, allowing arbitrary local file read via `../../`, `/etc/...`, or `~/`.
- [HIGH] lib/pack.js:L9,L125: Statically imports `lib/screens.js` (spawns headless Chrome via `HOST_ENV_VAR`) and defaults output to `path.resolve('./copyright-out')` in cwd.
- [HIGH] lib/pyrun.js:L7-8 & lib/python/{applyinfo,codeextract,manualgen,srcgen}.py: Uses host-branded env `HOST_ENV_VAR` and IPC stdout marker `##HOST_ENV_VAR##` across JS and all 4 Python scripts.
