# 采购三单匹配对账引擎（PO/送货单/发票）

- **SSP 服务编号**：`ssp-cap-supplier-three-way-recon`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（仅离线预置纯 JS `xlsx@0.18.5` 及 Apache-2.0 传递依赖、零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **多格式三单离线接入与含税金额优先识别**：支持离线读取 CSV、TSV、JSON、XLSX/XLS 格式的采购订单（PO）、送货单（Delivery）与发票（Invoice）；在发票表头同时存在“不含税金额”与“含税金额/价税合计”时按优先级准确锁定含税总额，杜绝误取不含税金额。
2. **精确 + 多维模糊三单匹配**：优先按采购单号/关联单号精确勾稽，缺失单号时结合供应商名称后缀归一化、金额容差（默认 `0.01` 元）、数量容差与日期窗口进行加权模糊匹配，自动发现漏发票、漏送货单、金额差异、数量差异、单号重复与超期开票/送货异常。
3. **批次台账持久化与异常复核留痕**：全部对账批次、差异人工复核结论（接受/退回）与核对标记持久化在单租户 `--data <tenant_dir>` 沙箱目录内，并支持一键导出 UTF-8 BOM 防公式注入的差异清单 CSV、已匹配清单 CSV 与 Markdown 汇总报告。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具及 JSON Schema
node bin/cli.mjs --list-tools

# 执行采购三单匹配对账并导出报告
node bin/cli.mjs --tool reconcile_supplier_three_way --data /path/to/tenant_data \
  --input '{"po_file":"po.csv","delivery_file":"delivery.csv","invoice_file":"invoice.csv","export_dir":"exports/batch1"}'

# 查看历史对账批次或记录差异复核结论
node bin/cli.mjs --tool decide_recon_exception --data /path/to/tenant_data \
  --input '{"action":"list_runs"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：输入表格需至少识别出单号与供应商/金额两列表头；非法公历日期与损坏金额单元格将被严格拒绝（置空）而非静默滚动或拼数字。
- **上游核心修复**：
  1. 修复 `util.js::parseAmount` 三处严重财务缺陷：`(-100)` 不再双重取反为 `+100`；`100abc200` 不再静默拼成 `100200`；`1.005` 采用精确十进制 `BigInt` 半入分舍入为 `1.01`。
  2. 修复 `util.js::normalizeDate` 对 `2026-02-31` 等非法公历日期静默滚动为 `2026-03-03` 的缺陷。
  3. 修复 `import.js::mapHeaders` 在“不含税金额”位于“含税金额”之前时误选不含税金额的列映射缺陷。
  4. 修复 `matcher.js::withinTolerance` 浮点减法噪声导致恰好 `0.01` 元差额误报超差的缺陷。
  5. 为 `util.js::escapeCsv` 增加电子表格公式注入防护，并彻底移除宿主机主目录写入与页脚外部标识。
