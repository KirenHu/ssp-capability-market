# 订单与客户真实毛利核算与亏损拆解引擎

- **SSP 服务编号**：`ssp-cap-order-customer-margin-costing`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`FINANCE_ACCOUNTING_AUDIT` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

面向制造与项目型企业的订单及客户真实毛利核算与亏损拆解引擎：支持导入订单收入、材料/BOM 成本与人工工时 CSV 台账，完成订单号归一化模糊匹配、单笔与客户维度毛利率统计、低毛利预警及材料超支/工时超支/报价偏低根因拆解。

### 核心能力亮点

1. 多表台账导入（`margin_import_tables`）：幂等导入订单收入、直接材料/BOM 清单与人工工时 CSV，支持表头别名识别与订单号归一化。
2. 毛利核算与亏损归因（`margin_compute_report`）：计算订单/客户真实毛利、红黑榜排名与材料/工时/报价三维度亏损拆解。

### 适用边界与已知局限

- **适用边界**：适用于中小型制造/贸易企业的订单级与客户级毛利离线核算；收入与成本通过租户隔离 JSON 账本持久化在 --data/margin_store 内。
- 材料与人工导入支持 UTF-8 CSV 及常见中英文别名表头，未映射单号将纳入未匹配诊断。
- 零收入订单毛利率返回 null 以避免除零 NaN/Infinity 污染报表。

### 上游修复与安全加固

1. 修复上游 lib/core/money.js::parseMoney 严重财务缺陷：消除 (-1000) 双重取反变成 +1000 的错误（统一返回 -1000），修复空括号 () 与裸货币符号 ¥ 静默变成 0 的缺陷（统一返回 NaN），并规范处理 -(1,000) 与非法数字后缀。
2. 修复上游 lib/core/dates.js::daysBetween 对无效日期静默返回 0 天差的缺陷，改为返回 NaN。
3. 重写 lib/core/paths.js，彻底移除 os.homedir()、~ 展开及宿主默认家目录存储回退，所有 CSV 与账本严格限定在 --data 沙箱目录内。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态本地账本服务，MarginStore 严格持久化在 --data/margin_store/margin.json，禁止 ~ 展开与路径穿越，拦截一切越界读写。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `margin_import_tables` | Import order revenue, material/BOM cost, and labor/overhead CSV tables into the tenant's isolated margin costing ledger with fuzzy header alias matching and order-ID normalization. |
| `margin_compute_report` | Compute per-order and per-customer gross margin, material/labor cost attribution sources, low-margin alerts, and root-cause loss breakdown from the tenant margin ledger. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool margin_import_tables --data /path/to/tenant_data --input '{"orders_csv":"orders.csv","materials_csv":"materials.csv","labor_csv":"labor.csv"}'
node bin/cli.mjs --tool margin_compute_report --data /path/to/tenant_data --input '{"target_margin_pct":20}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
