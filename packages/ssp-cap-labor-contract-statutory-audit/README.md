# 劳动合同法定条款与试用期合规批量核查引擎

- **SSP 服务编号**：`ssp-cap-labor-contract-statutory-audit`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`HR_RECRUIT_PAYROLL_OA` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

中国劳动合同法定条款与试用期合规批量核查引擎：支持批量审核员工合同台账 CSV/JSON 的合同期限倒挂、到期预警、劳动合同法第十九条试用期上限（含 <3 个月不得约定试用期）及第二十条试用期工资 80% 整型分下限校验。

### 核心能力亮点

1. 批量合同合规审计（`audit_labor_contracts_batch`）：支持 CSV/JSON 批量核查到期/已过期合同、起止日期倒挂、超长试用期及试用期薪资低于 80% 红线。
2. 单合同试用期与薪资下限精算（`verify_probation_and_wage_floor`）：整型分精度校验第十九条四档试用期上限与第二十条 80% / 最低工资双重下限。

### 适用边界与已知局限

- **适用边界**：适用于中国《劳动合同法》法定形式要件、日期期限与试用期比例的离线合规初筛；仅作 HR 合规预审，不构成正式法律意见。
- 地方最低工资标准需由调用方通过 local_min_wage 参数显式传入，未内置各省市年度调标表。
- 对非结构化扫描件合同文本需先经上游 OCR 提取后以 CSV 或 JSON 传入。

### 上游修复与安全加固

1. 修复 lib/v2-domain-ops.js 缺失《劳动合同法》第十九条“合同期限不满三个月不得约定试用期（0 个月）”档位的问题。
2. 修复 lib/v2-domain-ops.js::parseCents 对超两位小数直接静默截断的问题，改为 BigInt 整型分半入舍入并对非法金额抛出结构化错误 E_LABOR_SALARY_INVALID。
3. 加固 lib/core/safe-path.js 目标文件 lstat 符号链接拦截，并清理 lib/core/labor.js 头部宿主包名注释。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态合规核查引擎，所有 CSV 输入与报告输出均严格限制在 --data 沙箱内，强制拦截路径穿越与符号链接逃逸。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `audit_labor_contracts_batch` | Batch-audit PRC labor contracts from CSV/TSV inside --data or inline JSON against statutory Art. 17 mandatory clauses, Art. 19 probation-period caps, Art. 20 probation wage floor (>= 80% base), and renewal/unsigned-contract risk. |
| `verify_probation_and_wage_floor` | Deterministic single-contract check of PRC Labor Contract Law Art. 19 probation duration ceiling (including <3m => 0 probation) and Art. 20 80% probation salary floor using integer-cent arithmetic. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool verify_probation_and_wage_floor --data /path/to/tenant_data --input '{"term_months":2,"probation_months":1,"base_salary":"10000.00","probation_salary":"8500.00"}'
node bin/cli.mjs --tool audit_labor_contracts_batch --data /path/to/tenant_data --input '{"csv_path":"employees.csv","as_of_date":"2026-06-01"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
