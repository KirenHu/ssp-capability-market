# 华为云 Terraform / HCL2 基础设施解析与 OpenAPI 部署编排服务 (`ssp-cap-huaweicloud-iac-deploy`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-huaweicloud-iac-deploy`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向华为云 Terraform/HCL2 基础设施模板解析、JSONPath 查询、部署制品打包与 RFS 开放接口签名部署编排的无头服务。
- **适用边界**：支持在 --data 沙箱内解析 .tf/.hcl/.tf.json 模板、打包部署 ZIP 制品，以及通过 SDK-HMAC-SHA256 签名调用华为云 RFS 栈列表与审批门控部署接口。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内真实 HCL2/AdmZip/JSONPath/Zod 执行及 127.0.0.1 回环 RFS 模拟服务端完成，生产部署需由宿主注入 HUAWEICLOUD_AK / HUAWEICLOUD_SK / HUAWEICLOUD_PROJECT_ID。
  - 已彻底剥离旧版宿主凭据存储依赖，所有凭据仅经由运行时环境变量注入，不在宿主家目录持久化任何明文密钥。
  - 离线容器内不预装 Terraform 二进制，基础设施模板解析、校验、制品打包与 RFS API 编排均可无头离线运行。

## 面向系统的标准调用接口

### 环境与凭证注入

- `HUAWEICLOUD_AK` / `HUAWEICLOUD_SK`: 华为云 IAM 访问密钥（必填，仅内存签名使用，不落盘，错误自动脱敏）。
- `HUAWEICLOUD_PROJECT_ID`: 华为云项目 ID（调用 RFS 接口时必填）。
- `HUAWEICLOUD_REGION` / `HUAWEICLOUD_RFS_ENDPOINT`: 可选区域与 RFS 端点覆盖。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool huaweicloud_iac_plan_and_deploy --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `huaweicloud_iac_plan_and_deploy`

Parse and validate Terraform/HCL2 templates inside --data, evaluate JSONPath queries, package deployment ZIP archives, and execute approval-gated Huawei Cloud RFS/IaC deployment API calls.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"endpoint":{"type":"string","description":"Optional Huawei Cloud RFS endpoint override (or env HUAWEICLOUD_RFS_ENDPOINT)"},"action":{"type":"string","enum":["parse_hcl","package_artifact","list_stacks","deploy_stack"]},"workspace_dir":{"type":"string","description":"Relative path inside --data"},"stack_name":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
