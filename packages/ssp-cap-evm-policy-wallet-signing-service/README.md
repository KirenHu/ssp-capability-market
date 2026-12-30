# EVM 链上钱包托管与策略门禁签名服务 (`ssp-cap-evm-policy-wallet-signing-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-evm-policy-wallet-signing-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 EVM 链上业务的无头加密钱包托管、BigInt Wei 限额/黑名单策略门禁评估及 EIP-712 签名服务。
- **适用边界**：支持租户隔离加密 Keystore 账户创建与查询、黑名单/单笔 Wei 限额/EIP-55 校验和门禁评估、策略通过后的 EIP-712 签名与脱敏审计日志以及 JSON-RPC 链状态探测。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已永久剥离桌面操作系统钥匙串模块（lib/pin.js），必须通过运行时环境变量 WALLET_PASSPHRASE 注入加密口令。
  - 所有签名操作均先经过黑名单与 BigInt Wei 限额策略评估，违规请求在解锁私钥前即被拦截。

## 面向系统的标准调用接口

### 环境与凭证注入

- `WALLET_PASSPHRASE`: 租户加密 Keystore 解锁口令（运行时环境变量注入，永不落盘或输出日志）。
- `EVM_RPC_URL`: 可选 EVM JSON-RPC 节点地址（支持回环模拟端点）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool evm_policy_wallet_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `evm_policy_wallet_ops`

Manage encrypted Ethereum Keystore accounts inside --data, evaluate spend limits/denylists/recipient policies on TxIntents, simulate JSON-RPC calls, and execute policy-approved EIP-712/transaction signing via ethers v6.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["create_account","list_accounts","evaluate_policy","sign_eip712","rpc_chain_status"]},"rpc_url":{"type":"string","description":"Optional EVM JSON-RPC endpoint URL (or env EVM_RPC_URL)"},"chain_id":{"type":"integer","default":1},"account_label":{"type":"string"},"address":{"type":"string"},"intent":{"type":"object"},"limits_config":{"type":"object"},"denylist_addresses":{"type":"array","items":{"type":"string"}},"typed_data":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
