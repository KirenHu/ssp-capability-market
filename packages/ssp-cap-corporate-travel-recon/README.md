# 企业差旅订单/发票/商旅卡三方对账引擎

- **SSP 服务编号**：`ssp-cap-corporate-travel-recon`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（仅离线预置纯 JS `xlsx@0.18.5` 及 Apache-2.0 传递依赖、零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **差旅三方整型分对账**：离线导入差旅订单（Trips）、发票（Invoices）与商旅卡消费流水（Cards）CSV，以 `±1` 分（`0.01` 元）舍入容差完成订单-发票-卡单三方勾稽，明确标记缺票、缺卡、金额超差与重复付款异常。
2. **舞弊与合规风险排查**：自动识别同一行程重复导入（`E_TRAVEL_TRIP_DUPLICATE`）、同一发票号或卡流水号跨不同行程重复报销（`invoice_reuse` / `card_reuse`）、同行程多票多卡重复绑定、超单笔限额与超日累计消费限额。
3. **差旅标准明细核算**：按固定差旅政策版本（生效日期区间与酒店/餐饮分精度标准），以 `BigInt` 精确计算逐项允许报销额与超标额。
4. **防公式注入双页签台账导出**：一键生成含 `Trips` 与 `Matches` 双工作表的标准 `.xlsx` 对账台账，自动中和文本单元格中的电子表格公式前缀；全部台账状态与导出文件严格隔离在单租户 `--data <tenant_dir>` 沙箱内。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具及 JSON Schema
node bin/cli.mjs --list-tools

# 执行差旅三方对账并导出双页签 XLSX 台账
node bin/cli.mjs --tool reconcile_corporate_travel --data /path/to/tenant_data \
  --input '{"trips_path":"trips.csv","invoices_path":"invoices.csv","cards_path":"cards.csv","max_order_cents":200000,"require_invoice":true,"export_filename":"travel-ledger.xlsx"}'

# 执行酒店/餐饮差标明细核查
node bin/cli.mjs --tool check_travel_policy_claims --data /path/to/tenant_data \
  --input '{"claims":[{"claimId":"C1","category":"hotel","units":2,"amountText":"1200.005"}],"snapshot":{"snapshotId":"POL-2026","effectiveFrom":"2026-01-01","effectiveTo":"2026-12-31","hotelNightCapCents":50000,"mealDailyCapCents":15000},"as_of_date":"2026-12-29"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：要求三张 CSV 表具备规范表头与 `trip_id` 关联键，CSV 金额最多 2 位小数且日期须为真实公历日期（自动拦截 `2026-02-30` 等非法日期）。
- **上游核心修复**：
  1. 完整剥离原版宿主框架并裁剪未使用的 `fflate` 与 `zod` 依赖，台账状态收敛至 `<dataDir>/travel-state.json`。
  2. 修复 `v2-domain-ops.js::parseCents` 静默截断 3 位小数（`10.009 -> 10.00`）与非数字触发未捕获 `BigInt SyntaxError` 的缺陷，改为半入舍入与结构化 `TravelError`，并兼容 JSON 整数分政策上限。
  3. 新增 XLSX 导出单元格公式注入中和防护，并将跨行程一票多报纳入三方对账异常原因。
