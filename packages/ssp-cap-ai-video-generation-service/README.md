# 多厂商 AI 文生与图生视频生成服务 (`ssp-cap-ai-video-generation-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-ai-video-generation-service`
- **业务域**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 DashScope、火山方舟、Google Veo 与 OpenAI 的无头多厂商 AI 文生/图生视频任务提交、异步状态轮询与安全落盘服务。
- **适用边界**：支持可配置厂商端点（https 或本地回环地址）、参考图魔数与沙箱路径校验、显式审批门控计费提交、任务轮询及 MP4 结果安全下载至 --data。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置页面与画廊预览 UI；计费类 submit_video 强制要求 approved=true 方可调用远端厂商接口。
  - 生产使用需由宿主按厂商注入对应 API Key 环境变量。

## 面向系统的标准调用接口

### 环境与凭证注入

- `DASHSCOPE_API_KEY` / `ARK_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY`: 对应视频生成厂商 API 密钥（运行时注入，不落盘）。
- `SSP_DATA_DIR`: 租户沙箱目录（存放输入参考图与下载的 MP4 输出文件）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool ai_video_generate_and_poll --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `ai_video_generate_and_poll`

Submit text-to-video or image-to-video generation jobs across DashScope/Volcengine/Google/OpenAI providers, poll job status, and save output MP4 strictly inside --data.

- **输入 Schema**: `{"type":"object","required":["provider","action"],"properties":{"provider":{"type":"string","enum":["dashscope","volcengine","google","openai"]},"endpoint_base":{"type":"string","description":"Optional provider API base URL override"},"action":{"type":"string","enum":["submit_video","poll_task","validate_reference_image"]},"prompt":{"type":"string"},"source_image_path":{"type":"string","description":"Optional relative path inside --data"},"task_id":{"type":"string"},"out_path":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","provider","action","data"],"properties":{"ok":{"type":"boolean"},"provider":{"type":"string"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
