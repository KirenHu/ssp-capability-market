# 交易策略网格/走步参数优化与防过拟合评估引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-strategy-walkforward-optimizer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`DETERMINISTIC_MATH_STATS_VALIDATION`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 Python 3 标准库交易策略网格/走步（Walk-Forward）参数优化与随机入场/块重采样防过拟合显著性评估引擎，零第三方依赖，支持确定性随机种子复现。

### 可用边界

适用于历史 OHLCV K 线 JSON 序列（建议 >= 120 根柱）的趋势交叉与过滤策略走步评估与统计显著性检验；不接入实盘撮合或实时行情源。

### 已知局限

- 历史样本少于 120 根柱时将明确拒绝切分训练/测试窗口以避免虚高过拟合结论。
- 蒙特卡洛显著性评估依赖历史收益块重采样与随机入场对照，仅用于策略筛选，不构成投资建议。

### 上游缺陷修复与安全加固

1. 修复 optimize.py 在 --save 写入 opts/{symbol}-opt.json 时直接拼接未校验 symbol 导致的路径穿越漏洞及文件句柄未关闭问题，强制校验 symbol 格式并限定输出在 --data 沙箱内。
2. 修复 optimize.py 与 significance.py 未拒绝 bool/NaN/Inf/close<=0 导致 math.log 值域异常与除零崩溃的数值缺陷。
3. 修复 significance.py 使用脆弱 rsplit("/") 导入路径及空 {} JSON 崩溃问题，并清除源码注释/帮助文案中的外部标识。

---

## 系统接口说明

### 暴露工具列表

- `optimize_strategy_walkforward`：Run grid/walk-forward parameter optimization on historical OHLCV bars (JSON inside --data or inline) with in-sample / out-of-sample split and overfitting diagnostics (pure Python 3 stdlib).
- `evaluate_strategy_significance`：Run permutation/bootstrap statistical significance and deflated-Sharpe anti-overfitting evaluation over strategy returns or optimization results inside --data.

### 多租户隔离与安全契约

- 无状态量化计算服务，所有 OHLCV 输入文件与可选优化报告输出均严格限制在 --data 沙箱目录内，强制校验 symbol 字符集阻断路径穿越。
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
node bin/cli.mjs --tool optimize_strategy_walkforward --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
