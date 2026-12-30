# 中国 12 城法定社保公积金与个税算薪核对引擎

- **SSP 服务编号**：`ssp-cap-cn-statutory-payroll-calc`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **12 城法定五险一金精确测算**：覆盖北京、上海、深圳、广州、杭州、成都、武汉、天津、重庆、苏州、南京、西安，支持分险种独立基数上下限夹紧与企业行业工伤费率配置，清晰区分社保小计、公积金金额与五险一金合计。
- **7 级累计预扣法个税计算**：内置 5000 元/月减除费用与 7 级超额累进税率表，支持专项附加扣除与年内累计预扣衔接。
- **端到端月度算薪与合规核验**：支持按企业薪资拆分比 + 受限安全绩效表达式求值生成应发、五险一金、个税、实发与企业总人力成本，自动执行重组与勾稽校验，并支持导出防表格公式注入的 UTF-8 BOM 工资条 CSV。
- **多租户配置隔离**：所有企业配置与城市参数覆盖均采用写时复制存于 `--data <tenant_dir>`，支持只读镜像部署。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool compute_employee_payroll --data /path/to/tenant_data \
  --input '{"city":"北京","contract_salary":20000,"months":1,"employee_name":"张三"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`manage_payroll_profile`、`calc_social_insurance`、`calc_cumulative_iit`、`compute_employee_payroll`。

## 已知边界与上游修复说明

- **关键财务缺陷修复**：修复原版将公积金重复计入 `per_total`/`emp_total` 后又在算薪与校验中二次扣减/累加的双重扣除缺陷；修复 `safeEval` 除零/一元负号/括号不匹配漏洞；禁止负薪资抬升夹紧；增加工资条 CSV 公式注入中和防护。
- **城市参数边界**：武汉、南京、苏州、重庆 4 城内置为 2025 参考值，生产发薪前可通过 `manage_payroll_profile`（`action: "refresh_statutory"`）按属地最新通告刷新。
