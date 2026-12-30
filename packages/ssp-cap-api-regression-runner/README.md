# 无头 HTTP 接口回归测试、多步流程编排与契约导出引擎 (`ssp-cap-api-regression-runner`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-api-regression-runner`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：无头 HTTP 接口回归测试、多步流程编排（变量提取/Cookie Jar/断言引擎）、cURL 解析及脱敏工作区/契约文档导出服务。
- **适用边界**：支持单接口请求发送、多步流程套件回归、cURL 命令静态解析、敏感凭据脱敏的工作区 JSON 导出与接口契约 Markdown/HTML 报告导出。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端可视化 React 面板或实时 SSE 事件流服务，所有编排与报告导出以无头 CLI/MCP 接口运行。
  - 请求执行默认仅允许 http/https 协议，拒绝 file:// 等非 HTTP 协议。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SSP_DATA_DIR`: 租户沙箱目录（存放 `store.json` 及导出的报告文件，也可通过 `--data` 指定）。
- `SSP_API_RUNNER_ALLOW_PRIVATE_NETWORK`: 设为 `1` 时允许访问回环/内网测试目标地址。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool api_regression_run_suite --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `api_regression_run_suite`

Execute multi-step HTTP API regression suites with variable extraction, cookie jars, secret redaction, deterministic assertions, and optional sanitized workspace/contract export inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["run_request","run_suite","parse_curl","export_workspace","export_contract"]},"request":{"type":"object"},"suite_id":{"type":"string"},"curl_command":{"type":"string"},"out_path":{"type":"string","description":"Optional relative path inside --data"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
