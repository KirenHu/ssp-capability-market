# 航空签派航前气象与备降场分析引擎 (`ssp-cap-aviation-dispatch-preflight`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-aviation-dispatch-preflight`
- **业务域**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向航空签派与航前准备的无头 METAR/TAF 气象解析、NOTAM 通告分类、航路备降场遴选与签派简报生成引擎。
- **适用边界**：支持可配置航空气象/NOTAM/航路接口端点（含本地回环模拟）、ICAO 四字码严格校验、租户航路记忆回退降级与结构化 Markdown 简报输出。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已永久移除依赖桌面浏览器的 Windy 气象图截屏模块（lib/windy.js），全部签派简报在无头 Linux 容器内纯文本/结构化运行。
  - 当在线航路接口返回 403/503 时自动降级至 --data/dispatch/route-memory.json 历史航路记忆，并在数据源状态中显式标注降级。

## 面向系统的标准调用接口

### 环境与凭证注入

- `SSP_DATA_DIR`: 租户沙箱目录（存放 `dispatch/route-memory.json` 航路记忆缓存）。
- `endpoint_overrides`: 可选调用参数，支持覆写 `weather_base_url` / `notam_base_url` / `route_base_url` / `forecast_base_url`。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool aviation_dispatch_preflight --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `aviation_dispatch_preflight`

Compute preflight aviation dispatch briefing (METAR/TAF weather, NOTAM parsing, enroute alternates selection, and Markdown briefing generation; headless without Windy browser maps).

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["prepare_briefing","parse_flight_input","select_alternates"]},"flight_or_route":{"type":"string","description":"e.g. ZBAA-ZSPD or flight number"},"departure_icao":{"type":"string","pattern":"^[A-Z]{4}$"},"arrival_icao":{"type":"string","pattern":"^[A-Z]{4}$"},"endpoint_overrides":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
