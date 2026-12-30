# 企业结构化数据质量剖析、规则清洗与契约校验引擎

- **SSP 服务编号**：`ssp-cap-data-quality-profiling`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：Apache-2.0（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **数据质量深度剖析与 6 维评分卡**：离线读取 CSV/TSV/JSON/JSONL（含 `.gz` 压缩），自动剥离 UTF-8 BOM 并识别逗号/分号分隔符，输出字段级分布统计、重复行检测与 6 维度质量评分卡。
- **确定性规则清洗与契约校验**：支持 `dedupe`、`fill-missing`、`coerce-type`、`normalize-unit`、`trim`、`map-values` 清洗规则链并生成清洗前后契约 Diff；支持 Schema、规则断言与引文定位校验，内置防 ReDoS 安全正则编译器。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool profile_dataset --data /path/to/tenant_data --input '{"input_path":"sales.csv"}'
node bin/cli.mjs --tool clean_dataset --data /path/to/tenant_data \
  --input '{"input_path":"sales.csv","rules":[{"rule":"dedupe","columns":["id"]}],"output_path":"out/sales_clean.csv"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`profile_dataset`、`clean_dataset`、`verify_dataset_contract`。

## 已知边界与上游修复说明

- 原生面向 CSV/TSV/JSON/JSONL（及 `.gz`），遇到 `.xlsx`/`.xls`/`.ods` 将显式报错并引导交由原生电子表格引擎处理。
- 已通过零依赖本地 `HarnessError` shim 彻底剥离原版全部宿主依赖，并在 `loadTable` 中接入自动分隔符识别。
