# ComfyUI 工作流编排与图像生成服务 (`ssp-cap-comfyui-workflow-generation-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-comfyui-workflow-generation-service`
- **业务域**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 ComfyUI API 的无头节点/模型清单探测、自定义工作流提交（/prompt）、历史查询与安全图像落盘服务。
- **适用边界**：支持可配置 COMFYUI_URL、系统状态与 checkpoints/loras/vae/controlnet 模型查询、显式 workflow_json 提交流程及输出图像安全下载至 --data/comfyui。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端预览面板及第三方角色检索/预设目录，调用方需显式传入 workflow_json。
  - 服务端返回的图像文件名经严格路径净化，拒绝含目录穿越字符的输出路径。

## 面向系统的标准调用接口

### 环境与凭证注入

- `COMFYUI_URL`: ComfyUI 服务地址（如 `http://127.0.0.1:8188` 或企业内网地址）。
- `SSP_DATA_DIR`: 租户沙箱目录（生成的 PNG 图像保存在 `<dataDir>/comfyui/`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool comfyui_workflow_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `comfyui_workflow_ops`

Inspect ComfyUI system stats and installed model checkpoints/LoRAs, submit ComfyUI prompt graphs, poll history, and save output PNGs strictly inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"comfyui_url":{"type":"string","description":"ComfyUI base URL (or env COMFYUI_URL)"},"action":{"type":"string","enum":["system_stats","list_models","queue_prompt","get_history"]},"category":{"type":"string","enum":["checkpoints","loras","vae","controlnet"],"default":"checkpoints"},"workflow_json":{"type":"object"},"prompt_id":{"type":"string"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
