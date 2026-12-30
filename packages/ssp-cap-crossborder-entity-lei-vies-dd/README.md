# 跨境交易对手 GLEIF LEI 与欧盟 VIES 税号核验服务 (`ssp-cap-crossborder-entity-lei-vies-dd`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-crossborder-entity-lei-vies-dd`
- **业务域**：`LEGAL_CONTRACT_COMPLIANCE`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向跨境贸易与风控合规的全球法人识别码（GLEIF LEI）主体检索、可靠性评估与欧盟 VIES 增值税号实时核验服务。
- **适用边界**：支持可配置 GLEIF/VIES 端点（含本地回环模拟）、20 位 LEI 格式校验与风险规则评分（保留 rules/risk-rules.json）、欧盟成员国税号核验及故障闭环处理。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 欧盟 VIES 成员国税务节点存在定期维护，遇 MS_UNAVAILABLE 或 503 时显式返回 unavailable/error（绝不误判为 valid）。
  - 非欧盟国家/地区税号不支持 VIES 校验，直接返回 unsupported。

## 面向系统的标准调用接口

### 环境与凭证注入

- `GLEIF_API_BASE`: 可选 GLEIF API 基地址（默认 `https://api.gleif.org/api/v1`）。
- `VIES_API_BASE`: 可选欧盟 VIES REST API 基地址（默认 `https://ec.europa.eu/taxation_customs/vies/rest-api`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool crossborder_entity_dd_verify --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `crossborder_entity_dd_verify`

Search global LEI entities via GLEIF API, verify EU VAT numbers via VIES, and synthesize structured counterparty due-diligence reliability dossiers.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["search_lei","build_dossier","check_eu_vat"]},"query":{"type":"string"},"lei":{"type":"string"},"country_code":{"type":"string","pattern":"^[A-Z]{2}$"},"vat_number":{"type":"string"},"gleif_base_url":{"type":"string"},"vies_base_url":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
