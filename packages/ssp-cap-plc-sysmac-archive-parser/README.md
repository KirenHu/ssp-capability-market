# 欧姆龙 Sysmac PLC 工程离线解析引擎

- **SSP 服务编号**：`ssp-cap-plc-sysmac-archive-parser`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`MANUFACTURING_SCM_LOGISTICS_ERP` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

欧姆龙 Sysmac Studio（.smc2 / .slr）PLC 工程归档离线解析引擎：纯 Node.js 零依赖解析 ZIP 中央目录、.oem 工程实体层级树、SLWD 变量表及 PouBody 梯形图/ST 程序逻辑体，并内置解压炸弹与越界切片防护。

### 核心能力亮点

1. 工程全量解析（`parse_sysmac_archive`）：离线提取 .oem 实体层级、SLWD 变量表与 PouBody 梯形图梯级逻辑。
2. 零解压目录巡检（`list_sysmac_archive_entries`）：不解压正文即可检查 ZIP 中央目录条目路径、压缩方式与安全限额。

### 适用边界与已知局限

- **适用边界**：适用于未加密的标准 Sysmac Studio .smc2/.slr 归档（store/deflate，单文件 <= 64 MiB、单条目解压 <= 32 MiB、累计解压 <= 128 MiB）；不支持加密 ZIP 与 ZIP64 扩展。
- 不支持加密 .smc2 归档或超过 4GB 的 ZIP64 容器。
- 非梯形图 JSON 的 ST/FBD 逻辑体仅返回原始源码与实体元数据，不做梯级语义转译。

### 上游修复与安全加固

1. 修复上游 lib/parser.mjs::read 中 zlib.inflateRawSync 缺少 maxOutputLength 导致的 ZIP 炸弹 OOM 风险，强制实施单条目 32 MiB / 归档累计 128 MiB 解压上限（超限返回 ARCHIVE_DECOMPRESSION_LIMIT_EXCEEDED）。
2. 修复上游 lib/parser.mjs 中央目录与本地文件头缺少边界校验（nameLen / compressedSize / localOffset 越界）的问题，异常归档统一返回 MALFORMED_ARCHIVE。
3. 清理头文件注释中的宿主标识，并支持从 --data 沙箱文件（<= 64 MiB）或 base64 缓冲区安全加载。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态只读归档解析服务，所有 archive_path 严格限定在 --data 沙箱内并校验文件体积上限，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `parse_sysmac_archive` | Offline-parse an Omron Sysmac Studio `.smc2` / `.slr` PLC project archive inside --data (or base64) to extract controller hardware metadata, tasks, POUs/programs, global/local variables, I/O maps, and EtherCAT/CIP topology. |
| `list_sysmac_archive_entries` | Inspect the ZIP central directory of a Sysmac `.smc2` archive inside --data without inflating payload bodies, reporting entry paths, sizes, compression methods, and safety limits. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool list_sysmac_archive_entries --data /path/to/tenant_data --input '{"archive_path":"plc_proj.smc2"}'
node bin/cli.mjs --tool parse_sysmac_archive --data /path/to/tenant_data --input '{"archive_path":"plc_proj.smc2","include_source_snippets":true}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
