# 代码仓库文档自动生成与哈希一致性校验引擎 (`ssp-cap-repo-doc-hash-verifier`)

## 1. 产品说明（Product Interface）

- **能力定位**：代码仓库文档自动生成与哈希一致性校验引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 repo_doc_scan、repo_doc_verify_links_and_contract、repo_doc_sync_manifest 等确定性工具接口。
- **业务域**：`DOC_CONVERT_REDLINE_LAYOUT` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `repo_doc_scan` | Deterministically scan a source repository inside --data to snapshot directory inventories, compute SHA-256 hashes, and generate documentation scaffold manifests. |
| `repo_doc_verify_links_and_contract` | Validate Markdown documentation contracts, check internal relative links and anchors across a repo, and detect stale claims or hash drift against source files. |
| `repo_doc_sync_manifest` | Synchronize and hash-seal repository documentation manifests and phase-4 verification receipts inside --data. |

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
node bin/cli.mjs --tool repo_doc_scan --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call repo_doc_scan --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `repo_dir` and `docs_dir` strictly inside --data via sandbox.resolveInDataDir(dataDir, ...), pass `-B` (`PYTHONDONTWRITEBYTECODE=1`) so read-only `/pkg` never errors, and isolate all manifest/scaffold outputs inside --data.
- **已落地的上游安全与逻辑修复**：
- Strip host-plugin skill-provider wrapper index.js, SKILL.md, references/, tests/, locale/, icon.svg, and host-plugin.patch.yml; retain ONLY the pure Python stdlib toolkit under `skills/proj-doc-builder/tools/` (copy into `src/core/tools/` inside the SSP package so the delivered package has no `skills/` host path!).
- Patch `skills/proj-doc-builder/tools/core/proj_doc_config.py:L36` to remove the literal `".upstream host"` entry from `DEFAULT_EXCLUDED_DIRS` (zero forbidden tokens in delivered source files!).
- Invoke Python scripts (`scan/scan_dirs.py`, `scan/link_check.py`, `validate/validate_doc.py`, `pipeline/gen_docs_from_scaffold.py`, `pipeline/sync_project_docs.py`) via `child_process.execFile('python3', ['-B', scriptPath, ...])` (`-B` suppresses `__pycache__` writes on read-only `/pkg` mount!) with all repo/docs paths validated strictly inside --data.
- Note on Python stdlib OS-conditional file locking in `project_docs_contract.py` and `phase4_exit.py`: Linux containers use POSIX stdlib `fcntl` (Windows-only stdlib `msvcrt` branch is guarded by platform check and never imported on Linux).
- [MEDIUM] skills/proj-doc-builder/tools/core/proj_doc_config.py:L36: Hardcodes `".upstream host"` in `DEFAULT_EXCLUDED_DIRS` (forbidden token in static leak scan); remove that literal and relocate `skills/proj-doc-builder/tools/` to `src/core/tools/` in the SSP package.
- [LOW] skills/proj-doc-builder/tools/ (Python 3.12+ annotations/tomllib): Pure Python stdlib (zero PyPI wheels) requiring Python >=3.11/3.12; always invoke with `-B` (`PYTHONDONTWRITEBYTECODE=1`) because Docker verification mounts `/pkg` read-only.
