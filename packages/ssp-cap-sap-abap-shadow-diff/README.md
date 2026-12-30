# SAP ABAP 对象拉取、影子比对与跨环境传输差异分析服务 (`ssp-cap-sap-abap-shadow-diff`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-sap-abap-shadow-diff`
- **业务域**：`CODE_AST_LINT_QUALITY`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 SAP ABAP 研发与跨环境传输治理的无头影子源码比对、SAP ADT 对象拉取、传输请求（TR）差异核查与隔离目标配置管理服务。
- **适用边界**：支持 CRLF/LF 归一化与多语言注释（德/中/英）ABAP 源码结构化行级 Diff、基于 Basic Auth + sap-client 的 SAP ADT REST XML/源码只读拉取、以及 --data 隔离目标配置。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 严格无头只读模式，禁用交互式 Web 工作台浏览器拉起与宿主机多 Agent 配置扫描。
  - 生产 SAP ADT 端点需由宿主通过 SAP_ADT_BASE_URL / SAP_USERNAME / SAP_PASSWORD / SAP_CLIENT 注入凭据。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SAP_ADT_BASE_URL`: SAP ADT REST 端点地址（如 `https://sap-dev.corp:8443`）。
- `SAP_USERNAME` / `SAP_PASSWORD` / `SAP_CLIENT`: SAP ADT Basic Auth 凭据与客户端号（默认 `100`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool sap_abap_shadow_diff --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `sap_abap_shadow_diff`

Compute structured ABAP source shadow diffs, inspect SAP ADT repository objects or transport requests against a configured SAP ADT endpoint, and manage isolated per-tenant SAP target configs inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["diff_abap_sources","adt_search","adt_fetch_source","adt_transport_inspect","list_configs"]},"base_url":{"type":"string","description":"SAP ADT base URL (or env SAP_ADT_BASE_URL)"},"sap_client":{"type":"string","default":"100"},"object_name":{"type":"string"},"transport_id":{"type":"string"},"before_source":{"type":"string"},"after_source":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
