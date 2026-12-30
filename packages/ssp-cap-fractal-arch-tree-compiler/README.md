# 分形系统架构树与规范化技术图谱编译器

- **SSP 服务编号**：`ssp-cap-fractal-arch-tree-compiler`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`DIAGRAM_MERMAID_CAD_RENDER` / `STATELESS`
- **运行环境**：Node.js >= 22（已完整离线内置 Linux 双架构 npm 运行时依赖、零桌面 GUI/Office，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

分形系统架构树与规范化技术图谱编译器：离线执行架构模块 Markdown/YAML 前置元数据 L1/L2 校验（父子层级、DAG 依赖环路、API 引用与策略规则）、编译规范化产物（tree.json / outline / api-index / manifest / SHA-256 回执）、语义化结构 diff 及单文件交互式 HTML 架构图谱渲染。

### 核心能力亮点

1. L1/L2 架构完整性校验（`arch_tree_validate`）：校验 YAML Frontmatter、父子层级、依赖有向无环图（DAG 环检测）、API 引用与策略规则。
2. 产物编译与单文件 HTML 渲染（`arch_tree_compile_and_render`）：输出规范化 tree JSON、API 索引、SHA-256 回执及防 XSS 转义的自包含 HTML 架构图谱。
3. 初始化与语义化 Diff（`arch_tree_init_and_diff`）：快速初始化分形根模块并计算两版架构树的语义化结构差异。

### 适用边界与已知局限

- **适用边界**：适用于架构即代码（Architecture-as-Code）Markdown/YAML 分形树离线校验、编译、渲染与版本比对；构建期已完成全量 TypeScript -> NodeNext ESM JS 预编译，运行期零构建工具依赖。
- 增量 git 变更分析在无 .git 目录或无 git 二进制的容器中优雅跳过，不影响离线树校验、编译、渲染与 diff。

### 上游修复与安全加固

1. 解决上游源码快照仅含原始 TypeScript（src/**/*.ts）而缺失预编译 lib/ 的关键打包阻断，在构建期使用 tsc 完整编译全部 20 个 NodeNext ESM JS 模块。
2. 彻底剥离上游宿主适配目录及未被引用的 vendor/{cosmokit,schemastery}，仅离线内置唯一运行时依赖 yaml@2.9.1（ISC）。
3. 编译前清理 toolset.ts、policy.ts、index.ts、primitives.ts 中的宿主注释与默认策略前缀，所有项目目录与 HTML 输出文件名均强制受限于 --data 沙箱与安全文件名校验。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线架构树编译与渲染引擎，所有 project_dir、before_dir、after_dir 与渲染输出 HTML 均严格限定在 --data 沙箱内并校验 safeOutName。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `arch_tree_validate` | Run L1/L2 structural validation on a fractal architecture tree (frontmatter schema, parent hierarchy, dependency DAG cycles, API references, layout hints, and policy rules). |
| `arch_tree_compile_and_render` | Compile a validated fractal architecture tree into canonical artifacts (tree JSON, outline, API index, manifest, SHA-256 receipt) or render a self-contained single-file interactive HTML architecture map inside --data. |
| `arch_tree_init_and_diff` | Initialize a new fractal architecture tree with a root module or compute deterministic structural diff between two compiled architecture tree snapshots. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool arch_tree_init_and_diff --data /path/to/tenant_data --input '{"action":"init","project_dir":"normify-app","root_id":"app","name_zh":"核心系统","name_en":"Core App"}'
node bin/cli.mjs --tool arch_tree_validate --data /path/to/tenant_data --input '{"project_dir":"normify-app"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
