# Jupyter Notebook 执行顺序与实验可复现性静态审计引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-jupyter-repro-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`CODE_AST_LINT_QUALITY`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖 Jupyter Notebook（.ipynb）静态可复现性审计与单元输出凭据脱敏引擎，无需执行内核即可检测乱序执行计数、未执行单元、硬编码绝对路径、未设随机种子、缺失环境锁文件与内嵌密钥，并支持 SARIF 输出。

### 可用边界

适用于 nbformat 3/4 标准 .ipynb JSON 文件或内联 JSON 对象；仅作静态结构分析，不启动 Jupyter 内核执行代码。

### 已知局限

- 静态规则无法替代真实运行期依赖重放，仅针对已保存的 .ipynb 文本与同目录环境声明文件做确定性核验。
- 凭据脱敏默认覆盖 sk-/ghp_/AKIA 等常见令牌模式，自定义私密格式需在上游补充规则。

### 上游缺陷修复与安全加固

1. 修复 lib/capture.js 扫描环境声明文件（requirements.txt 等）时未校验 lstat/realpath 导致外部符号链接文件大小与 SHA-256 泄露的安全缺陷。
2. 替换 SARIF driver.name 与源码模块头注释中的旧宿主命名，剥离外部运行时封装实现零外部依赖。

---

## 系统接口说明

### 暴露工具列表

- `audit_jupyter_notebook`：Statically audit a `.ipynb` Jupyter notebook inside --data (or inline JSON) for non-monotonic execution counts, unexecuted cells, hardcoded absolute paths, unseeded randomness, missing environment lockfiles, and embedded secrets, returning structured findings and optional SARIF.
- `sanitize_notebook_cell_secrets`：Redact embedded API keys and tokens (`sk-...`, `ghp_...`, `AKIA...`) from Jupyter notebook cell outputs before archiving or sharing.

### 多租户隔离与安全契约

- 无状态只读审计服务，所有 .ipynb 与同目录环境文件扫描均严格限定在 --data 沙箱内并阻断逃逸符号链接。
- 所有读写路径必须落在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内；越界相对路径（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接统一返回 `E_SANDBOX_VIOLATION`。

### CLI 接口

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 输出完整能力清单
node bin/cli.mjs --manifest

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 调用指定工具
node bin/cli.mjs --tool audit_jupyter_notebook --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
