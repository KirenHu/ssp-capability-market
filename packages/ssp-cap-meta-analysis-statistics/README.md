# 循证研究 Meta 分析效应量合并与异质性统计引擎

- **SSP 服务编号**：`ssp-cap-meta-analysis-statistics`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：Apache-2.0（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **标准效应量换算**：支持 OR/logOR、RR/logRR、Cohen's d、Pearson r、均值差 SMD 与置信区间反推标准误（SE）。
- **固定与随机效应合并**：执行固定效应与 DerSimonian-Laird 随机效应逆方差合并，输出 Cochran Q、I²、τ²、Egger 偏倚筛选（严格按 k≥10 门控）、森林图结构数据与可复现 R `metafor` 脚本。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool pool_meta_analysis --data /path/to/tenant_data \
  --input '{"studies":[{"label":"S1","effect":0.3,"se":0.1},{"label":"S2","effect":0.5,"se":0.12}],"export_r_script":true,"out_path":"out/forest.R"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`pool_meta_analysis`、`convert_effect_size`。

## 已知边界与上游修复说明

- 要求输入置信区间对称于效应量所在分析尺度（非对称原始 OR 区间将被显式拒绝）；随机效应实现 DerSimonian-Laird 估计量。
- 已清理 R 脚本头部外部宿主标识，并做好标签字符串 JSON 转义防脚本注入。
