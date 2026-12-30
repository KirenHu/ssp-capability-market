# AI 推理服务容器部署与自动降级运维引擎 (`ssp-cap-llm-inference-endpoint-deployer`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-llm-inference-endpoint-deployer`
- **业务域**：`API_OPENAPI_TEST_DEVOPS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 OpenAI/vLLM 兼容大语言模型推理端点的无头健康探测、部署风险与网络出口策略评估、后端能力目录查询及状态注册表管理引擎。
- **适用边界**：支持对 OpenAI/vLLM 兼容端点执行 /health 与 /v1/models 多阶段健康检查、评估 GPU 显存占比与端口风险策略、校验网络出口合规性及管理位于 --data 内的端点注册表与审计日志。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 vLLM/OpenAI 推理服务端完成健康探测、风控策略、网络策略及注册表状态校验。
  - 真实容器拉起与 GPU 推理部署依赖宿主机 Docker 守护进程及 NVIDIA Container Toolkit，离线无守护进程容器内仅执行非守护进程探活、策略与注册表工作流。
  - 全部状态注册表、审计日志、指标与锁文件均强制约束于 --data/inference-state 目录内，绝不读写宿主 ~/.ai-infra 目录。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SSP_DATA_DIR` / `--data`: 状态注册表、策略、指标与审计日志隔离根目录（映射到 `<dataDir>/inference-state`）。
- `INFERENCE_API_KEY`: 可选推理端点 Bearer 密钥（按需注入，不落盘）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool inference_endpoint_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `inference_endpoint_ops`

Probe OpenAI-compatible LLM inference endpoint health/usability, evaluate deployment risk/policy/netpolicy, inspect backend capabilities, and manage deployment registry state inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["health_check","list_backends","evaluate_risk","check_netpolicy","list_registry"]},"endpoint_url":{"type":"string","description":"Inference HTTP endpoint URL"},"model_name":{"type":"string"},"config":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
