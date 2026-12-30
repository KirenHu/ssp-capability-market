# 声明式矢量图表与因果图示编译引擎 (`ssp-cap-declarative-vector-plate-compiler`)

## 1. 产品说明（Product Interface）

- **能力定位**：声明式矢量图表与因果图示编译引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 compile_vector_plate、audit_svg_safety 等确定性工具接口。
- **业务域**：`MARKETING_CONTENT_POSTER_DESIGN` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Uses deterministic heuristic character-width table (no headless browser font engine), so ultra-wide exotic Unicode glyphs may slightly over/under-estimate label width.

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `compile_vector_plate` | Compile a declarative diagram spec (chart, flow/causal graph, timeline, or matching exercise) into deterministic, XSS-sanitized standalone SVG markup and optional .svg file inside --data. |
| `audit_svg_safety` | Run strict SVG markup safety validation (blocking <script>, foreignObject, javascript: URIs, and event handler attributes) against raw SVG text or an .svg file inside --data. |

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
node bin/cli.mjs --tool compile_vector_plate --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call compile_vector_plate --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Primary compilation returns SVG string directly in JSON without disk writes; optional `out_svg_path` writes exclusively inside `--data` via `sandbox.resolveInDataDir(dataDir, p)`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/client.js`, `lib/client.js.map`, `lib/core.mjs.map`, `lib/index.js`, `lib/index.js.map`, `host-plugin.patch.yml`, `locale/`, `icon.svg`, `README.md`, `package.json`.
- ANTI-LEAK & PATH SCRUB in `lib/core.mjs`: (1) `L2` `var PLUGIN = 'upstream-module'` -> `'vector-plate-compiler'`; (2) `L2509` `this.rootDir = path.join(this.cwd, '.upstream host', 'plates')` -> `path.join(this.cwd, '.plates')`; (3) `L3111,L3186,L3276,L3372,L3484` `owner: 'upstream-module'` -> `'vector-plate-compiler'`.
- STATELESS SERVICE BINDING: Expose pure in-memory `compilePlate(spec)` and `assertSafeSvgMarkup(svg)` as primary stateless tools (matching `STATELESS_EPHEMERAL`), with optional sandboxed `.svg` file export strictly confined inside `--data` via `sandbox.resolveInDataDir(dataDir, out_svg_path)` (never writing to `process.cwd()`).
- [HIGH] lib/core.mjs:L2,L2509,L3111,L3186,L3276,L3372,L3484: Hardcodes `PLUGIN = 'upstream-module'`, `owner: 'upstream-module'`, and `PlateStore.rootDir = path.join(this.cwd, '.upstream host', 'plates')`.
