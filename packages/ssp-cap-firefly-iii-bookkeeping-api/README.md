# Firefly III 财务账本受控读写服务 (`ssp-cap-firefly-iii-bookkeeping-api`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-firefly-iii-bookkeeping-api`
- **业务域**：`FINANCE_ACCOUNTING_AUDIT`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Firefly III REST API v1 的无头财务账户/流水查询、汇总报表、CSV 沙箱导出及策略门控记账服务。
- **适用边界**：支持通过 FIREFLY_BASE_URL 与 FIREFLY_API_TOKEN 查询账户、交易流水与汇总报表、导出 CSV 至 --data 沙箱及执行正数金额校验与审批门控的记账写入，永久阻断 /data/purge、/data/destroy、/cron 与 /batch/finish 破坏性端点。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 Firefly III v1 服务端完成，生产部署需由宿主注入 FIREFLY_BASE_URL 与 FIREFLY_API_TOKEN。
  - 本 MIT 客户端包仅通过标准 HTTP REST 协议对接外部 Firefly III 服务，不含也不链接任何 Firefly III 服务端代码（保持清晰的独立网络边界）。
  - 所有破坏性端点（/data/purge、/data/destroy、/cron、/batch/finish）在策略层与客户端层双重硬阻断，即使传入 approved: true 也不可绕过。

## 面向系统的标准调用接口

### 环境与凭证注入

- `FIREFLY_BASE_URL`: Firefly III 服务基地址（必填或通过 `base_url` 注入）。
- `FIREFLY_API_TOKEN`: Firefly III Personal Access Token（Bearer 认证，仅内存使用，错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool firefly_bookkeeping_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `firefly_bookkeeping_ops`

Query Firefly III accounts, transactions, budgets, categories, and financial summaries, or submit policy-checked bookkeeping records (strictly blocking destructive purge/destroy endpoints).

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Firefly III server URL (or env FIREFLY_BASE_URL)"},"action":{"type":"string","enum":["list_accounts","list_transactions","summary_report","create_transaction","export_csv"]},"start_date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"end_date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"payload":{"type":"object"},"out_path":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
