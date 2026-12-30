# 企业多语言国际化（i18n）AST 硬编码文案与词条一致性审计引擎

- **SSP 服务编号**：`ssp-cap-i18n-ast-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`CODE_AST_LINT_QUALITY` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

企业多语言国际化（i18n）AST 硬编码文案扫描与多格式词条一致性审计引擎：支持 JSON / YAML / Flutter ARB / Xcode .xcstrings / Android strings.xml 六道发布门禁检查（漏翻、占位符不一致、ICU 复数完整性、空值、代码孤儿键），以及 JSX/TSX/Vue/JS/TS AST 硬编码文案提取与轻量翻译批次编排。

### 核心能力亮点

1. 多格式词条六道门禁审计（`i18n_audit_locales`）：覆盖 JSON、YAML、ARB、.xcstrings、Android strings.xml，精准捕获漏翻键与 `{placeholder}` 不一致。
2. 多框架 AST 硬编码扫描（`i18n_scan_hardcoded_strings`）：内置 `@babel/parser` 与 `@vue/compiler-dom` 扫描 TSX/JSX/Vue 硬编码界面文案。
3. 低 Token 翻译分批（`i18n_prepare_translation_batch`）：输出紧凑术语锁定批次供下游确定性本地化。

### 适用边界与已知局限

- **适用边界**：仅开放无头只读/分析子命令（audit、scan、batch）；已彻底屏蔽本地 HTTP 界面服务及修改宿主配置文件的安装子命令，所有运行状态隔离在 --data 内。
- 上游 apply 命令对单项目超出 20 条自动回写存在 Pro 限制；本能力包聚焦 100% 免费无上限的 audit、scan、batch 核心审计与编排能力。

### 上游修复与安全加固

1. 移除宿主插件、浏览器界面与安装器入口，仅封装无头 CLI 子命令 audit / scan / batch。
2. 运行子进程强制覆写 HOME、TMPDIR、YUNFAN_HOME 与 GLOTGRID_HOME 至 --data 沙箱内部子目录，并开启 DO_NOT_TRACK=1，确保零文件逃逸至宿主机家目录或 /tmp。
3. 清理内置 CJS 打包体中的宿主安装器标识，并附齐全部 15 个内嵌第三方组件的完整开源许可证文本。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 隔离运行状态服务，子进程 HOME/TMPDIR/GLOTGRID_HOME/YUNFAN_HOME 全部强制重定向至 --data/.state 与 --data/.tmp，workspace_path 严格限定在 --data 沙箱内。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `i18n_audit_locales` | Audit multi-format locale files (JSON, YAML, Flutter ARB, Xcode .xcstrings, Android strings.xml) across 6 release gates: missing keys, placeholder mismatches, ICU plural integrity, empty values, and optional code orphan detection. |
| `i18n_scan_hardcoded_strings` | AST-scan JSX/TSX/Vue/JS/TS UI source files for hardcoded user-facing strings that bypass i18n t(...) translation calls. |
| `i18n_prepare_translation_batch` | Generate compact (<1,500-token) glossary-locked batches of missing translation keys for deterministic downstream localization. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool i18n_audit_locales --data /path/to/tenant_data --input '{"workspace_path":"web_app","base_locale":"en"}'
node bin/cli.mjs --tool i18n_scan_hardcoded_strings --data /path/to/tenant_data --input '{"workspace_path":"web_app"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
