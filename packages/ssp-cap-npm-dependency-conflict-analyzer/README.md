# Node 依赖图冲突与锁文件漂移治理引擎

- **SSP 服务编号**：`ssp-cap-npm-dependency-conflict-analyzer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`CODE_AST_LINT_QUALITY` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

纯离线只读分析 Node.js 项目依赖树（node_modules 与 package-lock.json），支持按包溯源依赖链（why）、去重统计多副本磁盘占用（dupes，自动识别 pnpm 共享 realpath 链接）、识别真实 peerDependency 冲突与锁文件漂移（conflicts），并生成只读修复方案与 overrides 片段（fix-plan）。

### 核心能力亮点

1. 依赖溯源（`npm_dep_why`）：还原任意包的全部安装副本与上游依赖引入链。
2. 重复副本检测（`npm_dep_dupes`）：区分真实多副本与 pnpm 共享 realpath 硬/软链接，量化磁盘占用。
3. 冲突诊断与修复建议（`npm_dep_conflicts_and_fix_plan`）：精准区分必选 peer 冲突、可选 peer 缺失与锁文件漂移，输出只读 overrides 修复片段。

### 适用边界与已知局限

- **适用边界**：适用于包含 package.json 与本地 node_modules 的 npm/pnpm/yarn 项目只读分析；不执行安装或网络请求，file:/npm:/git:/dist-tag 协议与 pnpm-lock.yaml/yarn.lock 诚实标注为未判定。
- 严格只读分析本地依赖目录，不执行 npm install 或任何磁盘写入。
- 锁文件对比覆盖 package-lock.json 与 npm-shrinkwrap.json；pnpm-lock.yaml 与 yarn.lock 仅标记未解析。
- 非 semver 区间（file:、git:、npm: 别名、dist-tag）诚实标注为 unevaluated，不误报冲突。

### 上游修复与安全加固

1. 移除上游宿主适配插件与内置 CLI，清理 lib/report.mjs、lib/actions.mjs、lib/format.mjs 中的宿主品牌标识。
2. 移除 process.cwd() 与 os.homedir() 默认回退，强制绑定显式 --data 沙箱内 project_dir。
3. 加固 lib/scan.mjs 符号链接解析与模块向上查找边界，拦截逃逸沙箱的符号链接并防止 resolvePackageFrom 越出项目根目录。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态只读依赖分析服务，所有 project_dir 均严格限定在单租户 --data 沙箱内，跳过并拦截越界符号链接，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `npm_dep_why` | Explain why a specific npm package is installed (including multiple copies) and trace every dependency chain pulling it into node_modules. |
| `npm_dep_dupes` | Detect duplicate installed copies of npm packages across node_modules (deduplicating pnpm hard/symlink realpaths) with per-copy disk byte sizes. |
| `npm_dep_conflicts_and_fix_plan` | Distinguish real peerDependency version conflicts from missing optional peers, detect package-lock.json drift, and optionally emit a read-only remediation plan with overrides snippets. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool npm_dep_why --data /path/to/tenant_data --input '{"project_dir":"app","package_name":"lodash"}'
node bin/cli.mjs --tool npm_dep_dupes --data /path/to/tenant_data --input '{"project_dir":"app"}'
node bin/cli.mjs --tool npm_dep_conflicts_and_fix_plan --data /path/to/tenant_data --input '{"project_dir":"app","action":"conflicts"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
