# 开源版权图库检索与文件头校验服务 (`ssp-cap-open-license-stock-image-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-open-license-stock-image-service`
- **业务域**：`MARKETING_CONTENT_POSTER_DESIGN`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 Wikimedia Commons 与 Openverse 开源版权图库的零依赖图库检索、CC 许可元数据提取与魔数校验下载服务。
- **适用边界**：支持开源版权图片检索（保留 CC0/CC-BY 许可与作者署名元数据）以及防 SSRF、防 HTML 伪装、严格隔离在 --data 内的二进制图像校验下载。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 默认拒绝一切内网与云元数据地址（如 169.254.169.254）下载请求，仅本地模拟测试时允许显式开启 127.0.0.1 回环。
  - 下载时强制执行二进制文件头魔数校验，HTML/错误页伪装的图像链接会被拒绝且不落盘。

## 面向系统的标准调用接口

### 环境与凭证注入

- `WIKIMEDIA_API_BASE`: 可选 Wikimedia Commons API 地址（默认 `https://commons.wikimedia.org/w/api.php`）。
- `OPENVERSE_API_BASE`: 可选 Openverse API 地址（默认 `https://api.openverse.org/v1/images/`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool open_license_image_scout --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `open_license_image_scout`

Search Wikimedia Commons and Openverse for open-license images with explicit SPDX/CC license metadata and download validated images strictly inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["search","download"]},"source":{"type":"string","enum":["wikimedia","openverse"],"default":"wikimedia"},"query":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":30,"default":5},"image_url":{"type":"string"},"out_path":{"type":"string","description":"Relative path inside --data"},"endpoint_overrides":{"type":"object"},"allow_loopback_mock":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
