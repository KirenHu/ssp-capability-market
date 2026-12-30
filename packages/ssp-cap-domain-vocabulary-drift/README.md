# 企业业务领域词表与多语言代码语义漂移检测引擎

- **SSP 服务编号**：`ssp-cap-domain-vocabulary-drift`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`CODE_AST_LINT_QUALITY` / `STATELESS`
- **运行环境**：Node.js >= 22（已完整离线内置 Linux 双架构 npm 运行时依赖、零桌面 GUI/Office，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

企业业务领域词表与多语言代码语义漂移检测引擎：基于版本化 YAML 领域词表离线扫描 TypeScript/JavaScript/Python 等源码仓库，精准定位重复实体类型（duplicate-type）、字段契约漂移（contract-drift）、符号命名变体（symbol-variant）及未映射业务术语（term-unmapped）。

### 核心能力亮点

1. 多语言语义漂移扫描（`vocab_drift_scan`）：对比 YAML 领域词表与 TS/JS/Python 源码定义，输出带 `file:line` 锚点与置信度的结构化漂移清单。
2. 严格 YAML 与 Schema 版本校验：语法损坏或不支持的词表版本号均快速失败并列出结构化校验问题。

### 适用边界与已知局限

- **适用边界**：适用于多语言源码仓库的离线全量（mode="all"）语义漂移静态扫描；已移除全部宿主插件与配置框架依赖，仅保留 yaml@2.9.1（ISC）依赖。
- mode="changed" 依赖仓库内的 git 历史比对，在无 git 环境中请使用 100% 纯 JS 的 mode="all"。

### 上游修复与安全加固

1. 移除 lib/index.js、lib/client.js 及 @deepseek-ai/schemastery 配置依赖，改为零外部配置依赖的纯 JS 默认对象，仅保留 yaml@2.9.1（ISC）。
2. 替换默认词表路径为宿主中立的 semantics.yaml，内联版本号避免迁移路径后 ENOENT，清理帮助文本中的宿主标识。
3. 强制通过 --data 沙箱校验 repo_dir 与 vocabulary_path，直接导出核心函数避免写入 MCP stdout 通道。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线静态扫描服务，repo_dir 与 vocabulary_path 严格受限于 --data 沙箱目录，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `vocab_drift_scan` | Scan a multi-language source repository against a versioned YAML domain vocabulary to detect duplicate types, contract drift, symbol variants, and unmapped business terms. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool vocab_drift_scan --data /path/to/tenant_data --input '{"repo_dir":"repo","vocabulary_path":"repo/semantics.yaml","mode":"all"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
