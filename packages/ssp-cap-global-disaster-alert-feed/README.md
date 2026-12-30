# 全球地震海啸与气象灾害实时预警引擎 (`ssp-cap-global-disaster-alert-feed`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-global-disaster-alert-feed`
- **业务域**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向 USGS 地震 GeoJSON、NOAA 海啸 Atom/CAP 与 NMC/Wolfx 气象灾害预警源的无头多源拉取、解析、震级过滤与租户级去重服务。
- **适用边界**：支持对 USGS、NOAA、NMC、Wolfx 等公开预警源执行 HTTP 拉取（支持回环模拟源地址覆写）、安全解析与基于 --data/disaster-alerts/seen.json 的 TTL 幂等去重，单源异常不阻塞健康数据源。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 USGS/NOAA/NMC/Wolfx 预警源完成去重、防 XXE 与部分源故障隔离测试。
  - 已彻底剥离 720KB 前端 React 界面与浏览器 Web Audio 声音告警模块，实现纯无头零外部 npm 依赖运行。
  - 已见事件去重状态强制持久化在 <dataDir>/disaster-alerts/seen.json 沙箱目录内。

## 面向系统的标准调用接口

### 环境与凭证注入

- 公开政府预警数据源（USGS / NOAA / NMC / Wolfx）无需密钥；支持通过 `source_url_overrides` 指向本地/内网镜像或回环测试源。
- `<dataDir>/disaster-alerts/seen.json`: 租户隔离事件 TTL 去重状态文件（严格限定在 `--data`）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool disaster_alert_feed_fetch --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `disaster_alert_feed_fetch`

Fetch and parse USGS earthquake GeoJSON, NOAA CAP/Atom alerts, JMA/NMC/Wolfx disaster feeds with regional geofence matching and TTL deduplication inside --data.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["fetch_alerts","parse_usgs_geojson","parse_atom_feed"]},"sources":{"type":"array","items":{"type":"string","enum":["usgs","noaa","nmc","wolfx"]},"default":["usgs"]},"min_magnitude":{"type":"number","minimum":0,"maximum":10,"default":4},"raw_payload":{"type":"string"},"source_url_overrides":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","alerts"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"alerts":{"type":"array","items":{"type":"object"}},"source_errors":{"type":"array","items":{"type":"object"}}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
