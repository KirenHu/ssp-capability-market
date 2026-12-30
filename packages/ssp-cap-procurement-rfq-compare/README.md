# 采购多供应商多币种报价标准化比价引擎

- **SSP 服务编号**：`ssp-cap-procurement-rfq-compare`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **多币种报价标准化与精度换算**：离线解析 RFC 4180 规范（含 UTF-8 BOM、引号转义与重复表头校验）的多供应商报价 CSV/JSON，支持 CNY、USD、EUR 三币种按调用方传入汇率执行 `BigInt` 整型分半入折算，彻底消除大额采购场景的浮点误差。
2. **采购风控异常识别与有效最低价排名**：按物料维度自动计算有效报价排名、价差与交期区间；自动标出过期报价（`valid_until < as_of`）、低于成本线倾销报价（`below_cost`）及超预算物料（`over_budget`），确保过期报价绝不被选为有效最低价。
3. **含运费落地总价加权评标**：支持基于固定规则版本（价格权重与交期权重基点）执行落地成本与交期综合评分，自动识别规则版本生效期外告警。
4. **安全导出与多租户隔离**：导出比价汇总 CSV 时自动对 `=`/`+`/`-`/`@` 开头的非数值公式文本执行前置单引号中和（保留合法负数金额），所有文件读写严格隔离在单租户 `--data <tenant_dir>` 沙箱内，并对非信任供应商/备注字段执行提示注入检测。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具及 JSON Schema
node bin/cli.mjs --list-tools

# 多币种报价比价并导出防注入 CSV
node bin/cli.mjs --tool compare_rfq_quotes --data /path/to/tenant_data \
  --input '{"quotes_csv_path":"quotes.csv","as_of":"2026-12-29","fx_rates":{"USD":7.15,"EUR":7.65},"export_filename":"rfq-compare.csv"}'

# 含运费落地成本与交期加权综合评分
node bin/cli.mjs --tool score_rfq_weighted_v2 --data /path/to/tenant_data \
  --input '{"quotes":[{"vendorId":"V1","unitPriceText":"10.999","quantity":10,"freightText":"5.00","leadTimeDays":7}],"snapshot":{"snapshotId":"S-2026","effectiveFrom":"2026-01-01","effectiveTo":"2026-12-31","priceWeightBps":7000,"leadTimeWeightBps":3000},"as_of_date":"2026-12-29"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：内置静态占位汇率（`1 USD = 7.20 CNY`、`1 EUR = 7.80 CNY`）不联网更新，生产调用请通过 `fx_rates` 传入当日汇率；仅支持 CNY/USD/EUR 三币种，其他币种显式报错拒绝。
- **上游核心修复**：
  1. 修复 `v2-domain-ops.js::parseCents` 静默截断超过 2 位小数的缺陷（改为 `BigInt` 半入舍入，如 `10.999 -> 11.00`）。
  2. 修复 `rfq.js::toCnyCents` 使用浮点舍入的隐患，改为 `BigInt` 整型基点半入舍入。
  3. 修复 `rfq.js::compareQuotes` 过期低价报价抢占有效最低价（rank 1）的缺陷，有效报价严格排在过期报价之前。
  4. 清理错误提示中的外部宿主路径残留，统一收口至 `--data` 沙箱与 `E_SANDBOX_VIOLATION` 拦截。
