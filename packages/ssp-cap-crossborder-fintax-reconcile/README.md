# 跨境电商月结核对与对公回单算税引擎

- **SSP 服务编号**：`ssp-cap-crossborder-fintax-reconcile`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、纯 ESM 与 BigInt 定点算术、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **14 项确定性算税模型**：覆盖增值税价税分离、跨境零售进口综合税、年终奖个税双轨比选、外贸出口免退税、生产企业免抵退税、综试区 4% 核定所得税与 300 万小微崖测算、供应商开票加点临界、平台涉税报送四层口径桥接、欧盟低值包裹、美线 T86 vs 9810 DDP 及 FBA 混合采购拆单，全部采用 BigInt 精确有理数半入舍入，彻底杜绝 IEEE-754 浮点漂移。
2. **多平台与结汇流水离线解析**：支持主流跨境电商平台账单、结汇通道流水与国内银行对公回单自动识别，兼容欧美德法多语种会计格式（括号负数、窄不换行空格、Unicode 减号、欧式小数逗号）并严格拒绝非法币种。
3. **Stage-3 对公回单五键核销与 P0 私户阻断**：按主体、账号、账期、参考号与金额/币种严格执行 1 对 1 法定五键核销，检出个人私户/非对公主体入账立即触发 P0 合规阻断告警。
4. **租户隔离历史归档与诊断报告导出**：可选将月度脱敏 KPI 快照落盘至 `<dataDir>/history.json`，并支持在 `--data` 沙箱内导出 HTML / Markdown / CSV 诊断体检报告。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境、依赖许可与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 执行确定性算税（增值税含税价拆分）
node bin/cli.mjs --tool run_crossborder_tax_calc --data /path/to/tenant_data \
  --input '{"scenario":"vat","params":{"amount":113,"rate":0.13,"inclusive":true}}'

# 离线核对跨境账单与对公银行回单、归档并导出 HTML 报告
node bin/cli.mjs --tool reconcile_crossborder_statements --data /path/to/tenant_data \
  --input '{"statement_paths":["statements/worldfirst.csv"],"bank_receipt_paths":["bank/cmb_receipt.csv"],"fx_rates":{"USD":7.2},"export_path":"reports/audit.html","save_history":true}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：本服务为纯离线核算引擎，不联网拉取实时汇率或在线政策文档；外币折算需由调用方显式提供 `fx_rates`。
- **上游核心修复**：
  1. 彻底剥离 `lib/ima.js` 外部知识库网络客户端与用户家目录配置，重写 `src/core/lib/history.js` 强制接收 `--data` 租户目录并将历史归档与写锁落盘至 `<dataDir>/history.json`。
  2. 重写 `src/core/lib/report.js::resolveExportTarget`，移除 `os.tmpdir()` 回退与宿主前缀文件名，所有报告导出严格限定于 `--data` 沙箱目录内。
  3. 清理全部渲染报告与历史归档 Schema 中的宿主标识残留，补齐 `folder_path` 空目录安全摘要、符号链接逃逸拦截与非信任账单提示注入检测。
