# 精确有理数、符号计算与金融工程引擎

- **SSP 服务编号**：`ssp-cap-exact-symbolic-finmath`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22 + Python >= 3.11（离线内置 `sympy==1.14.0` 与 `mpmath==1.3.0` 轮子，零外网依赖，支持 Linux `x86_64` 与 `aarch64`）
- **开源许可**：MIT（依赖 SymPy & mpmath 均为 BSD-3-Clause，详见 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

- **零浮点误差精确运算**：基于 SymPy 有理数与符号引擎消除 `0.1 + 0.2` 浮点误差，支持含税/不含税精确往返、微积分、线性代数与多步命名变量推演。
- **金融工程与中文业务公式包**：内置 NPV/IRR（自动拦截多变号现金流歧义多根）、Black-Scholes 期权定价、债券定价、单位换算及中文财税/人力/零售/制造公式包。
- **安全 AST 白名单与租户审计历史**：严格禁止任意 Python `eval`/属性逃逸/大指数 DoS，所有计算历史 `history.jsonl` 与自定义汇率 `currency.json` 隔离存储于 `--data <tenant_dir>`。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool evaluate_exact_math --data /path/to/tenant_data \
  --input '{"steps":[{"name":"a","expr":"0.1 + 0.2"},{"name":"inc","expr":"tax_included(1000, 0.13)"}],"expr":"tax_excluded(inc, 0.13)"}'
node bin/cli.mjs --tool query_calc_history --data /path/to/tenant_data --input '{"limit":20}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`query_calc_history`、`evaluate_exact_math`。

## 已知边界与上游修复说明

- 默认汇率为内置离线参考值，实时汇率可通过 `--data/currency.json` 覆盖；内置个税函数为月度速算公式，年度累计预扣正式算薪请使用 `ssp-cap-cn-statutory-payroll-calc`。
- 已修复原版默认回退写入 `~/.calc` 与当前目录 `.calc` 的越界行为，强制绑定 `--data` 沙箱。
