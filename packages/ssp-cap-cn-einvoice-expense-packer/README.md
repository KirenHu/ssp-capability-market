# 中文数电票（OFD/XML/PDF）解析查重、水单匹配与 A4 拼版报销引擎

- **SSP 服务编号**：`ssp-cap-cn-einvoice-expense-packer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 核心业务能力

1. **多格式离线解析**：支持中国数电票 OFD（内置纯 JS ZIP/zlib 安全解压与防 Zip-Slip 校验）、国税标准 XML（含 `<TotalTax-includedAmount>` 连字符标签与常见别名）、文本层电子发票 PDF，以及微信/支付宝/银行导出 CSV 支付水单（自动识别 UTF-8/UTF-8-BOM/UTF-16LE/GB18030）。
2. **高精度查重与风控审计**：全链路采用 `BigInt` 分精度（整型分）计算，杜绝浮点误差；支持 20 位全电票号归一化查重，自动识别价税倒挂（`TAX_FIELDS_SWAPPED`）、价税勾稽超差（`TAX_ARITHMETIC_MISMATCH`）、红字冲销票（`RED_INK_CREDIT`）、连号发票（`CONSECUTIVE_INVOICE_NO`）及周末餐饮（`WEEKEND_DINING`）。
3. **水单自动匹配**：按日期窗口与可配置金额容差（默认 `0` 分精确匹配，支持 `1` 分即 `0.01` 元舍入容差）完成发票与支付水单勾稽。
4. **一键生成交付物**：原子导出 UTF-8 BOM Excel 兼容报销明细 CSV 与纯离线生成的 A4 多拼版（`2-up-portrait` / `2-up-landscape` / `4-up`）打印汇总 PDF 1.4。

## 多租户隔离与安全机制

- 所有输入输出路径严格限制在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。
- 对发票与水单中的非信任文本字段（销方/购方/商品名称/交易对方）自动执行控制字符清洗与提示注入检测，命中时在 `prompt_injection_flags` 中显式标记。

## 标准调用方式

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 扫描发票目录并查重汇总
node bin/cli.mjs --tool expense_dedup_invoices --data /path/to/tenant_data \
  --input '{"folder_path":"invoices"}'

# 导出报销明细 CSV 与 A4 拼版 PDF
node bin/cli.mjs --tool expense_fill_sheet --data /path/to/tenant_data \
  --input '{"folder_path":"invoices","output_path":"out/reimbursement.csv"}'
node bin/cli.mjs --tool expense_merge_a4_pdf --data /path/to/tenant_data \
  --input '{"folder_path":"invoices","output_path":"out/a4_pack.pdf","layout":"2-up-portrait"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：纯扫描图像型 PDF（无内嵌文本层/XML 附件）及加密 PDF 需先经上游 OCR/解密预处理，本引擎会将其隔离记入 `warnings` 而不中断批量任务。
- **上游核心修复**：
  1. 补齐国税数电票 `<TotalTax-includedAmount>` 标签优先级，避免与不含税 `<TotalAmount>` 并存时误取不含税金额，并增加价税倒挂与勾稽超差风控规则。
  2. 优化 CSV 支付水单金额列解析优先级，在“不含税金额、税额、含税金额”乱序表头下优先匹配含税/实付金额列。
  3. 增强 20 位全电票号跨缺失发票代码场景的统一查重，明确输出扫描毛额、重复剔除额与最终净额。
  4. 新增可配置分精度容差 `amount_tolerance_fen` 与符号链接逃逸硬拦截。
