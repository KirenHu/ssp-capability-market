# 中国企业工商与 11 维风险尽调查询服务 (`ssp-cap-cn-enterprise-credit-dossier`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-cn-enterprise-credit-dossier`
- **业务域**：`LEGAL_CONTRACT_COMPLIANCE`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向中国企业的无头工商主体检索与 11 维股权、高管、投资变更及司法经营风险尽调报告服务。
- **适用边界**：支持企业名称/信用代码模糊检索、11 个标准工商与司法风险维度查询、按 Key 指纹隔离的内存 TTL 缓存及结构化尽调报告渲染。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端 113KB React 查询卡片与宿主凭据存储，凭据需通过环境变量注入。
  - 生产查询消耗企业风鸟 API 额度，失败请求不自动重试以免重复扣费。

## 面向系统的标准调用接口

### 环境与凭证注入

- `RISKBIRD_API_KEY`（或 `FENGNIAO_API_KEY`）: 风鸟企业查询 API Key（必填，运行时注入不落盘）。
- `RISKBIRD_BASE_URL`: 可选接口基地址覆写（默认 `https://m.riskbird.com/prod-qbb-api` 或本地回环地址）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool cn_enterprise_credit_dossier --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `cn_enterprise_credit_dossier`

Search Chinese enterprises by name/USCC, query Riskbird credit/litigation/equity dimensions, and render structured due-diligence dossiers.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"Optional Riskbird API base URL override"},"action":{"type":"string","enum":["search_company","query_dimension","build_dossier"]},"keyword":{"type":"string"},"credit_code":{"type":"string"},"dimension":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
