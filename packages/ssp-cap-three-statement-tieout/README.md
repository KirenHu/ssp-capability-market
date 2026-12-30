# 财务三表勾稽核对与取证底稿引擎

- **SSP 服务编号**：`ssp-cap-three-statement-tieout`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：Apache-2.0（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **15 项财务三表全自动算术勾稽**：覆盖资产负债表内部平衡、利润表逐级计算、现金流量表净增加额/期末余额/货币资金衔接、跨期现金期初期末衔接（`CF_LINK`）及留存收益滚动表勾稽。
- **浮点容许与自定义容差**：严格拒绝字符串/空值/超量级溢出数值，在支持自定义容差的同时自动兼容 IEEE-754 浮点微差（如 `0.1 + 0.2 = 0.3`）。
- **可复现工作底稿与取证清单**：自动输出中文 Markdown 勾稽底稿及包含输入/输出 SHA-256 摘要的取证清单 JSON。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool check_three_statements --data /path/to/tenant_data \
  --input '{"input_path":"statements.json","tolerance":0.01,"format":"markdown","out_report_path":"out/workpaper.md","out_evidence_path":"out/evidence.json"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`check_three_statements`。

## 已知边界与上游修复说明

- 仅作算术勾稽校验，不提供审计意见、税务鉴证或会计准则重分类；不做多币种汇率换算。
- 已清理原版取证清单中的外部宿主标识，统一使用 `ssp-cap-three-statement-tieout/evidence/v1`。
