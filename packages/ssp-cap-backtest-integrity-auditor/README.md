# 量化回测未来函数、真实成交与样本功效审计引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-backtest-integrity-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`DETERMINISTIC_MATH_STATS_VALIDATION`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖量化回测完整性静态与统计审计引擎，针对回测交易工件与 OHLCV 行情柱离线核验成交价可行性、未来函数静态模式、交易独立性、随机入场蒙特卡洛基准与统计样本功效。

### 可用边界

适用于标准 JSON 格式的回测交易记录工件、OHLCV K 线数组与 Python/JS 策略源码静态审计；不连接外部实时行情接口。

### 已知局限

- 静态未来函数检查基于规则模式匹配，未命中模式不代表绝对无逻辑泄漏。
- 成交价核验精度受输入 OHLCV 周期粒度约束，同柱进出交易在粗粒度 K 线下标记为不可验证。

### 上游缺陷修复与安全加固

1. 修复 artifact.js 对 costs === null 抛出 TypeError 的崩溃缺陷，并支持空交易数组安全审计。
2. 修复 fill-validation.js 与 random-baseline.js 未校验 OHLCV 递增时间序、low <= high 及 close > 0 导致 close === 0 产生 Infinity/NaN 的严重数值缺陷。
3. 修复 report.js 在 tradesChecked === 0 时除零产出 NaN 的问题，并清除所有核心文件 JSDoc 中的旧包名标识。

---

## 系统接口说明

### 暴露工具列表

- `audit_backtest_integrity`：Audit a quantitative strategy backtest artifact against OHLCV market bars for fill-price feasibility (inside bar high/low), lookahead-bias linting, trade independence, random-baseline comparison, and statistical sample power.
- `lint_strategy_lookahead`：Statically lint quantitative strategy source code (Python/JS) for lookahead-bias anti-patterns (e.g. negative `.shift(-1)`, future-peeking global normalization, centered rolling windows).

### 多租户隔离与安全契约

- 无状态只读审计服务，所有可选 JSON 工件、行情文件与策略源码路径严格限定在 --data 沙箱目录内。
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
node bin/cli.mjs --tool audit_backtest_integrity --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
