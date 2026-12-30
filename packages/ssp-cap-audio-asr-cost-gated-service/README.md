# 预算门禁音视频语音转写服务 (`ssp-cap-audio-asr-cost-gated-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-audio-asr-cost-gated-service`
- **业务域**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：内置离线二进制音频头时长探测与硬性美元预算门禁（max_usd）的无头音视频语音转写（OpenAI 兼容 ASR）服务。
- **适用边界**：支持 WAV/MP3/MP4 容器头离线时长解析、转写前硬性成本预算拦截、OpenAI 兼容 /audio/transcriptions 多格式（JSON/TXT/SRT）转写及密钥脱敏。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 离线时长探测覆盖常见 WAV/MP3/MP4 容器，损坏或非常见容器诚实标记为 unknown 时长并受预算闸门保护。
  - 生产转写需注入 ASR_API_KEY（或 OPENAI_API_KEY）与对应兼容端点 ASR_BASE_URL。

## 面向系统的标准调用接口

### 环境与凭证注入

- `ASR_API_KEY`（或 `OPENAI_API_KEY`）: 语音转写服务 API 密钥（运行时注入，不落盘）。
- `ASR_BASE_URL`: OpenAI 兼容 ASR 接口基地址（如 `https://api.openai.com/v1` 或回环模拟地址）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool audio_asr_probe_and_transcribe --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `audio_asr_probe_and_transcribe`

Probe WAV/MP3/MP4 binary headers offline to estimate duration & USD cost, enforce hard max_usd cost cap, and transcribe audio via OpenAI-compatible /audio/transcriptions endpoint.

- **输入 Schema**: `{"type":"object","required":["file_path","action"],"properties":{"file_path":{"type":"string","description":"Relative path inside --data to audio file"},"action":{"type":"string","enum":["probe_and_estimate","transcribe"]},"base_url":{"type":"string","description":"OpenAI-compatible ASR base URL (or env ASR_BASE_URL)"},"model":{"type":"string","default":"whisper-1"},"price_per_min_usd":{"type":"number","minimum":0,"default":0.006},"max_usd":{"type":"number","minimum":0,"default":1},"format":{"type":"string","enum":["json","text","srt"],"default":"json"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
