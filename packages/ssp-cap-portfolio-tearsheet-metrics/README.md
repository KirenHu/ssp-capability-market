# 投资组合绩效归因与风险指标 Tearsheet 引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-portfolio-tearsheet-metrics`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`FINANCE_ACCOUNTING_AUDIT`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 Python 3 标准库投资组合绩效归因与风险指标 Tearsheet 引擎，离线计算 CAGR、Sharpe、Sortino、Calmar、最大回撤、历史 VaR/CVaR、Ulcer 指数、基准相对 Alpha/Beta/信息比率并支持安全 SVG/HTML 报表导出。

### 可用边界

适用于周期收益率数组、{date, ret} JSON/CSV 或 OHLCV K 线序列的描述性绩效分析；样本期数小于 30 时显式标注统计噪声风险提示。

### 已知局限

- VaR 与 CVaR 采用历史非参数分位数法，不包含参数尾部假设。
- 当累计净值跌破或等于零（如极端高杠杆爆仓 <-100%）时，CAGR 钳位为 -1.0 避免复数异常。

### 上游缺陷修复与安全加固

1. 修复 tearsheet.py 在 --save 模式下先写 reports/ 文件再调用 os.makedirs("reports") 导致空目录必现 FileNotFoundError 的顺序崩溃缺陷。
2. 加固 symbol 字符集校验阻断路径穿越，并对 HTML/SVG 报告标题执行 html.escape() 防御 XSS 注入。
3. 修复 n<=1 除零、total<=0 复数幂运算崩溃 json.dumps、以及 peak<=0 除零三项高危数学缺陷，并清除源码文档串中的外部标识。

---

## 系统接口说明

### 暴露工具列表

- `compute_portfolio_tearsheet`：Compute institutional portfolio performance & risk metrics (CAGR, Sharpe, Sortino, Calmar, Max Drawdown, VaR/CVaR, Beta/Alpha/IR vs optional benchmark, monthly returns table) from daily/periodic returns JSON/CSV inside --data (pure Python 3 stdlib).
- `compare_portfolio_vs_benchmark`：Compare two return series (strategy vs benchmark) and return excess return, tracking error, information ratio, upside/downside capture, and alpha/beta.

### 多租户隔离与安全契约

- 无状态财务绩效分析服务，所有输入收益率文件与可选 HTML/JSON 报表输出均严格限定于 --data 沙箱内。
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
node bin/cli.mjs --tool compute_portfolio_tearsheet --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
