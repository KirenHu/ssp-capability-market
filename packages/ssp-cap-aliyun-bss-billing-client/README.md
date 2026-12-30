# 阿里云 BSS OpenAPI 账户余额、代金券与按模型/实例账单查询服务 (`ssp-cap-aliyun-bss-billing-client`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-aliyun-bss-billing-client`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向阿里云 BSS OpenAPI 与配额中心的无头账户余额、代金券、储值卡及月度账单总览查询服务，内置 HMAC-SHA1 RPC 签名与凭据脱敏。
- **适用边界**：支持可配置 BSS RPC 端点（默认 https://business.aliyuncs.com 或回环模拟地址）、账户余额/代金券/月度账单查询与只读配额汇总。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置面板或浏览器 OAuth 登录流，已禁用宿主机 ~/.aliyun/config.json 回退读取，仅接受运行时环境变量或调用参数凭据。
  - 生产环境建议使用具备只读 BSS/配额权限的 RAM 子账号或临时 STS 凭据。

## 面向系统的标准调用接口

### 环境与凭证注入

- `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET`: 阿里云 RAM AccessKey 凭据（必填，不落盘；亦兼容 `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET`）。
- `ALIYUN_SECURITY_TOKEN`: 可选临时 STS 安全令牌。
- `ALIYUN_BSS_ENDPOINT`: 可选 BSS OpenAPI 端点覆写（默认 `https://business.aliyuncs.com/`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool aliyun_bss_billing_query --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `aliyun_bss_billing_query`

Query Alibaba Cloud BSS OpenAPI account balance, available coupons/resource packages, monthly bill summary, and quota usage via HMAC-SHA1 signed RPC.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"endpoint":{"type":"string","description":"Optional BSS RPC endpoint override (or env ALIYUN_BSS_ENDPOINT)"},"action":{"type":"string","enum":["balance","coupons","bill_overview","summary"]},"billing_cycle":{"type":"string","pattern":"^\\d{4}-\\d{2}$"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
