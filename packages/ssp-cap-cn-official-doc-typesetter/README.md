# 国标公文（GB/T 9704）自动排版引擎 (`ssp-cap-cn-official-doc-typesetter`)

## 1. 产品说明（Product Interface）

- **能力定位**：国标公文（GB/T 9704）自动排版引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 typeset_cn_official_docx、validate_official_doc_spec 等确定性工具接口。
- **业务域**：`OFFICIAL_DOC_GOV_ADMIN` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Embeds GB/T 9704 font names (`FangSong_GB2312`, `SimHei`, `KaiTi_GB2312`) in OOXML XML without bundling proprietary font binary files; visual rendering depends on recipient Word/WPS fonts.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `typeset_cn_official_docx` | Typeset a structured Chinese government/enterprise official document (公文) into a GB/T 9704-2012 compliant `.docx` file inside --data (A4 margins, FangSong/HeiTi/KaiTi typography, red-header版头, document number发文字号, seal block落款, page numbers). |
| `validate_official_doc_spec` | Validate a GB/T 9704 official document JSON spec (required title/body structure, date format, forbidden output path escapes) before typesetting. |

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
node bin/cli.mjs --tool typeset_cn_official_docx --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call typeset_cn_official_docx --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Node wrapper resolves `spec_path` (or writes temp spec JSON inside `--data`) and `out_docx` strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)`, always passing explicit `-o <resolvedOutPath>` and `--base-dir <dataDir>` to vendored `.venv/bin/python3 scripts/export_docx.py`.
- **已落地的上游安全与逻辑修复**：
- Strip `index.js` (host skill loader + unused npm deps `skills`, `yaml`, `nostics`, `tar`), `host-plugin.patch.yml`, `SKILL.md`, `agents/`, `manifest.json`, `references/`, `templates/`, `package.json`, `README.md`, `.done`.
- CRITICAL SECURITY FIX in `scripts/export_docx.py:L563-570`: `out = args.out or spec.get('output')` passes untrusted `spec['output']` directly to `os.makedirs` and `doc.save(out)` with ZERO sandbox check! Patch `export_docx.py` to require `--base-dir` (or always enforce CLI `-o <sandboxed_path>` ignoring `spec['output']`) and verify `Path(out).resolve().is_relative_to(base_dir.resolve())` with symlink rejection.
- XML SANITIZATION GUARD in `scripts/export_docx.py`: strip illegal XML 1.0 control bytes (`\x00-\x08`, `\x0b`, `\x0c`, `\x0e-\x1f`) from text runs before writing via `python-docx` so dirty input text never crashes `lxml`.
- [CRITICAL] scripts/export_docx.py:L563-570: CONFIRMED SECURITY BUG: `out = args.out or spec.get('output')` passes unvalidated `spec['output']` directly to `os.makedirs` and `doc.save(out)`, allowing arbitrary filesystem write outside `--data`.
