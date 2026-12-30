# 科研与实验报告统计量（t/F/r/χ²/z）p 值一致性核验引擎

- **SSP 服务编号**：`ssp-cap-apa-statistics-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：Apache-2.0（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **APA 统计量抽取与精确重算**：离线识别文稿中的 `t`、`F`、`χ²`、`r`、`z` 统计量与 95% 置信区间，使用不完全 Beta/Gamma 分布精确重算 p 值，标出不一致项与显著性决策反转错误（Decision Error）。
- **受控 GRIM 均值粒度校验**：严格按 `N < 100` 且整数刻度门控校验均值的数学可达性，防止对大样本或连续量表误报。
- **多格式审计报告导出**：支持 JSON、Markdown 与 SARIF 2.1.0 标准静态审计格式。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool audit_apa_statistics --data /path/to/tenant_data \
  --input '{"text":"t(28) = 1.50, p = 0.01","alpha":0.05,"format":"sarif","out_path":"out/apa.sarif"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`audit_apa_statistics`、`recompute_stat_pvalue`、`check_grim_mean_granularity`。

## 已知边界与上游修复说明

- 已使用 `node:crypto` SHA-256 替换外部 `stableId` 依赖，并修复原版正则漏检 Unicode 负号 `−`（U+2212）的问题。
