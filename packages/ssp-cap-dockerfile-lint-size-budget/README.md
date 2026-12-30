# Dockerfile 静态安全规范审计与镜像体积预算门禁引擎 (`ssp-cap-dockerfile-lint-size-budget`)

## 1. 产品说明（Product Interface）

- **能力定位**：Dockerfile 静态安全规范审计与镜像体积预算门禁引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 dockerfile_lint、dockerfile_size_budget、dockerfile_context_and_base_audit 等确定性工具接口。
- **业务域**：`API_OPENAPI_TEST_DEVOPS` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `dockerfile_lint` | Run 16 deterministic static security and best-practice rules against a Dockerfile (with inline and .container-audit-ignore suppression audit trails and automatic secret masking). |
| `dockerfile_size_budget` | Estimate final container image layer count and byte budget (base image snapshot + local package size table + COPY context bytes minus .dockerignore) against an optional MiB budget gate. |
| `dockerfile_context_and_base_audit` | Audit build context bloat (.dockerignore coverage, large directories), inspect base image freshness/sizing, or explain any of the 16 lint rules. |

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
node bin/cli.mjs --tool dockerfile_lint --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call dockerfile_lint --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Resolve `context_dir` (defaulting to dataDir) and `dockerfile_path` via sandbox.resolveInDataDir(dataDir, ...) before passing `{ root, file }` into lib/engine.mjs::runAction.
- **已落地的上游安全与逻辑修复**：
- Strip host-plugin host wrapper plugin.mjs, host naming file upstream-module.naming.json, and upstream lib/cli.js (which hardcodes 'upstream-module' in USAGE).
- Patch lib/engine.mjs:L4, L131, L181, L236, L279, L307, L323, L372 to replace hardcoded `tool: 'upstream_tool'` and comment references with host-neutral `'dockerfile_audit'`.
- Patch lib/engine.mjs:L42-43, L339 resolveDockerfile/runAction to require sandbox-resolved `root` and `file` paths inside --data instead of falling back to `process.cwd()`.
- Guard lib/size.mjs directory traversal so symlinks inside the build context pointing outside --data are never followed during COPY byte estimation.
- [HIGH] lib/engine.mjs:L131, L181, L236, L279, L307, L323, L372: Every report object hardcodes `tool: 'upstream_tool'`, which directly violates the zero-forbidden-token gate unless replaced in-package.
- [MEDIUM] lib/engine.mjs:L42-43 & lib/size.mjs: `resolveDockerfile` defaults to `process.cwd()` and allows arbitrary paths outside tenant workspace; `size.mjs` uses `stat`/`readdir` without blocking symlinks escaping context root.
