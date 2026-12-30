# 跨工作簿主键对账与差异核查引擎

- **SSP 服务编号**：`ssp-cap-table-reconciler`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、内联纯 JS 表格解析核心、纯离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **主键对齐与重复键诚实上报**：支持单列及复合主键（NFKC + 去空格 + 大写规范化）全外/内/左/右连接对齐；主键重复时显式记录 `duplicate-key` 错误且整键不猜测配对，左右孤儿行完整列出。
2. **高精度定点数值容差核查**：基于 `BigInt` 定点算术按两侧最大有效小数位精确比较金额/数量，支持绝对容差（`abs`）与相对容差（`rel`），准确识别容差临界差异与正负号反转，并自动清洗货币符号与千分位逗号。
3. **一键输出差异工作簿**：纯离线生成包含「汇总 / 差异明细 / 仅A存在 / 仅B存在 / 合并结果」5 个工作表的标准 `.xlsx` 差异报告。

### 适用边界与上游修复
- **适用边界**：适用于 CSV/TSV/XLSX 明细对账；YAML 配置采用防炸弹受限子集，显式拒绝锚点/别名/标签。
- **上游修复**：剥离外部宿主依赖并将表格解析核心以主机中立组件 `table-ingest-core@0.2.20` 内联打包；修复原版小数位截断导致 `100.00` vs `100.015` 在 `abs=0.01` 下漏报差异的精度缺陷；修复孤立 `-`/`.` 误判为 `0` 并新增货币符号前缀清洗。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- `file_a`、`file_b` 与 `out_diff_xlsx` 均严格限定在 `--data <tenant_dir>` 沙箱内，任何路径穿越或逃逸符号链接一律抛出 `E_SANDBOX_VIOLATION`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool reconcile_tables --data /path/to/tenant_data \
  --input '{"file_a":"ar.csv","file_b":"bank.csv","config":{"a":{"table":"ar","keys":["id"]},"b":{"table":"bank","keys":["id"]},"compare":[{"a":"amount","b":"amount","kind":"number","abs":0.01}]},"out_diff_xlsx":"out/diff.xlsx"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
