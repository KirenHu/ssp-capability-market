# 多格式代码测试覆盖率解析与缺口定位引擎 (`ssp-cap-code-coverage-report-analyzer`)

## 1. 产品说明（Product Interface）

- **能力定位**：多格式代码测试覆盖率解析与缺口定位引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 coverage_report_summary、coverage_file_gaps 等确定性工具接口。
- **业务域**：`CODE_AST_LINT_QUALITY` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `coverage_report_summary` | Parse LCOV, Cobertura XML, Istanbul/Vitest/Jest JSON, or Go cover.out coverage reports and return overall line coverage plus worst-covered files sorted ascending. |
| `coverage_file_gaps` | Extract exact contiguous uncovered line intervals [start, end] for a target source file inside an LCOV, Cobertura, Istanbul JSON, or Go cover.out report. |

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
node bin/cli.mjs --tool coverage_report_summary --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call coverage_report_summary --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `report_path` (file or directory) strictly inside --data via sandbox.resolveInDataDir(dataDir, report_path) and reject symlinks escaping --data during directory auto-discovery.
- **已落地的上游安全与逻辑修复**：
- Remove line 4 `import { defineTool } from 'host-runtime-sdk'` and the host-plugin `apply(ctx)` wrapper (L212-366) from lib/index.js, exporting pure functions `parseLcov`, `parseGoCover`, `parseIstanbul`, `parseCobertura`, `loadCoverage`, `summarize`, and `ranges` directly (eliminates ALL 17 @deepseek-ai/* peer deps -> zero-dependency package!).
- Fix confirmed upstream bug in lib/index.js:L100-112 (`parseCobertura`): parse XML attributes order-independently and allow both double and single quotes so `<line hits="0" number="42"/>` is NOT silently dropped.
- Fix confirmed upstream bug in lib/index.js:L42-75 (`parseGoCover`): expand `[startLine, endLine]` ranges from Go cover.out (`file:start.col,end.col stmts count`) instead of recording only `startLine`.
- Scrub 'upstream-module' / 'DeepSeek Harness' comment at lib/index.js:L1 and enforce sandbox.resolveInDataDir(dataDir, report_path) instead of defaulting to process.cwd().
- [HIGH] lib/index.js:L100-112 (`parseCobertura`): CONFIRMED REAL UPSTREAM BUG: Hardcoded attribute-order regex `<line\b[^>]*\bnumber="(\d+)"[^>]*\bhits="(\d+)"` silently drops every `<line>` where `hits` precedes `number` (common in JaCoCo/pytest-cov variants) or where XML uses single quotes.
- [HIGH] lib/index.js:L42-75 (`parseGoCover`): CONFIRMED REAL UPSTREAM BUG: `parseGoCover` extracts only `startLine` from `file:startLine.col,endLine.col` and discards `endLine`, severely undercounting uncovered lines for multi-line Go statements/branches.
- [HIGH] lib/index.js:L4: Top-level `import { defineTool } from 'host-runtime-sdk'` pulls 17 host peer deps into the single file; stripping the host-plugin wrapper turns it into a zero-dependency pure ESM library.
