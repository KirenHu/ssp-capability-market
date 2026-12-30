# 服务器 OpenBMC / OneTree FFDC 硬件诊断日志解包与 14 域资产清点引擎 (`ssp-cap-bmc-ffdc-log-analyzer`)

## 1. 产品说明（Product Interface）

- **能力定位**：服务器 OpenBMC / OneTree FFDC 硬件诊断日志解包与 14 域资产清点引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 bmc_dump_ingest、bmc_dump_detect、bmc_dump_inventory、bmc_dump_manage 等确定性工具接口。
- **业务域**：`API_OPENAPI_TEST_DEVOPS` ｜ **优先级**：`P1` ｜ **状态模型**：`STATEFUL_LOCAL_STORE`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATEFUL_LOCAL_STORE，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Native Node >=22.15 `zlib.createZstdDecompress` handles `.tar.zst` without external `zstd`; `.zip` fallback relies on Linux `unzip`/`tar` unless pure-JS ZIP extraction is used. Document container binary requirements in manifest.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `bmc_dump_ingest` | Safely unpack an OpenBMC/OneTree FFDC diagnostic archive (.tar, .tar.gz, .tgz, .tar.zst, .tzst, .zip) into the tenant store, detect the dump root and SP-X lineage, and build its 14-domain hardware diagnostic inventory. |
| `bmc_dump_detect` | Inspect an already-extracted directory inside --data to locate the OpenBMC/OneTree dump root, compute marker confidence score, and detect legacy SP-X lineage. |
| `bmc_dump_inventory` | Build the 14-domain classified hardware diagnostic file map and directory tree for a registered dump ID. |
| `bmc_dump_manage` | List registered FFDC dumps in the tenant store or delete a dump by ID. |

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
node bin/cli.mjs --tool bmc_dump_ingest --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call bmc_dump_ingest --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：本地状态持久化计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Instantiate `new DumpStore(path.join(dataDir, 'dumps'))` in src/service.mjs and resolve every archive_path / extracted_dir / rel_path through sandbox.resolveInDataDir(dataDir, p).
- **已落地的上游安全与逻辑修复**：
- Strip host webServer route entrypoint lib/index.js and React UI lib/client.js; wrap lib/store.js (DumpStore), lib/extract.js, lib/detect.js, and lib/inventory.js directly in src/service.mjs.
- Patch lib/store.js:L22 storeRoot() to remove the fallback `path.join(os.homedir(), '.local', 'share', 'upstream-module')` (forbidden host token + homedir escape) and require an explicit dataDir passed from --data / SSP_DATA_DIR.
- Patch lib/store.js:L97-138 ingestArchive() so SSP wrapper copies or stages archives using sourceKind='path' (never deleting caller's original archive file on ingest failure via fs.rmSync(resolved) at L136), and patch lib/store.js:L179-192 resolveFile() to call fs.realpathSync() and verify the real target remains inside realpath(meta.rootDir).
- Patch lib/extract.js:L290-309 extractZip() to enforce DEFAULT_MAX_FILES and DEFAULT_MAX_TOTAL_BYTES BEFORE extraction (via pure-JS central-directory inspection or zip listing size check) and reject Windows drive-letter paths (C:\) and symlink entries prior to writing extracted files to disk.
- [HIGH] lib/extract.js:L290-309 (`extractZip`): `extractZip` invokes system `unzip`/`tar` BEFORE scanning for symlinks (`rejectZipLinkEntries` runs post-extraction) and does NOT enforce `maxFiles` or `maxTotalBytes` on `.zip` archives (only `extractTar` enforces them), creating zip-bomb and symlink-write race risks.
- [HIGH] lib/store.js:L22, L113-116, L136, L179-192: `storeRoot()` falls back to `~/.local/share/upstream-module` (forbidden `upstream host` token + homedir); `ingestArchive()` defaults to `sourceKind='upload'` which moves (`renameSync`) or deletes (`rmSync`) the caller's input file on error; `resolveFile()` lacks `realpathSync` symlink verification.
