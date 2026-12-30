# 贷款真实年化 IRR、摊销表与银行流水核对引擎

- **SSP 服务编号**：`ssp-cap-loan-apr-schedule-audit`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`FINANCE_ACCOUNTING_AUDIT` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

贷款真实年化利率（复利 EAR / 单利名义 APR）、整型分精度摊销表生成（等额本息、等额本金、先息后本；ACT/360、ACT/365、30/360）、银行还款流水逐期分厘核对、提前还款省息对比、多方案比价与 LPR 重定价重算引擎。

### 核心能力亮点

1. 真实年化换算（`loan_real_apr`）：基于整型分二分法 IRR 计算复利年化与单利年化，揭示等本等费隐性利率差。
2. 摊销表与流水核对（`loan_schedule_and_audit`）：零残差整型分摊销，支持 ACT/360、ACT/365、30/360 计息基准与逐期 1 分级差异定位。
3. 提前还款 / 比价 / LPR 重定价（`loan_prepay_compare_lpr`）：量化缩期与减供省息差异、按真实年化排序方案并支持 LPR 调息重算。

### 适用边界与已知局限

- **适用边界**：适用于人民币及固定周期分期贷款的数学核算与 CSV/TSV 还款流水对账；仅做确定性金融数学计算，不构成法律或投资建议。
- 银行对账单仅直接接受 CSV/TSV 文本或沙箱内文件，不直接解析原始 .xlsx 工作簿。
- 不含地方契税、增值税等非贷款本息税费规则。

### 上游修复与安全加固

1. 移除上游宿主适配入口，直接暴露核心整型分金融核算与对账引擎。
2. 阻断 lib/tools.mjs::loadScheduleText 对未校验调用方路径的直接 readFileSync 访问，强制通过 --data 沙箱校验 csv_path 后读取解码。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态金融计算引擎，所有银行流水 csv_path 严格限定在 --data 沙箱目录只读访问，拦截路径穿越与逃逸符号链接，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `loan_real_apr` | Compute true nominal APR and effective EAR (via exact integer-cent bisection IRR) from loan principal, fees, and monthly installment stream, exposing hidden flat-rate markup. |
| `loan_schedule_and_audit` | Generate an exact-cent amortization schedule (equal payment, equal principal, interest-only; ACT/360, ACT/365, 30/360) and optionally audit a bank repayment CSV statement for penny discrepancies. |
| `loan_prepay_compare_lpr` | Audit early prepayment interest savings (shorten-term vs reduce-payment), rank multiple competing loan offers by true APR, or re-amortize a mortgage after an LPR rate reset. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool loan_real_apr --data /path/to/tenant_data --input '{"principal":100000,"term_months":12,"monthly_payment":8884.88}'
node bin/cli.mjs --tool loan_schedule_and_audit --data /path/to/tenant_data --input '{"action":"schedule","principal":1000000,"annual_rate":3.85,"term_months":360}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
