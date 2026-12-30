# CalDAV/CardDAV 日历日程与通讯录同步服务 (`ssp-cap-caldav-carddav-schedule-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-caldav-carddav-schedule-service`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向企业及标准 CalDAV/CardDAV 服务端的无头日历日程同步、RFC 5545 iCalendar 解析与 RFC 6350 vCard 通讯录解析服务。
- **适用边界**：支持可配置 CalDAV/CardDAV 服务端基地址（兼容标准 DAV 及回环模拟地址）、日历发现、日程查询、本地 ICS/vCard 解析及显式审批门控的新增日程操作。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 不含桌面端设置卡片；写入型操作（create_event）强制要求 approved=true 方可执行。
  - 生产环境连接云端 DAV 服务时需注入对应账号与 App 专用密码。

## 面向系统的标准调用接口

### 环境与凭证注入

- `CALDAV_BASE_URL`: CalDAV/CardDAV 服务端基地址（可选，支持 `https://` 或本地回环地址）。
- `CALDAV_USERNAME` / `CALDAV_PASSWORD`: CalDAV/CardDAV 账号与专用密码（不落盘）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool caldav_carddav_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `caldav_carddav_ops`

Discover calendars, query/parse RFC 5545 iCalendar events and RFC 6350 vCard contacts over CalDAV/CardDAV XML, and execute approval-gated event creation.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"base_url":{"type":"string","description":"CalDAV/CardDAV server URL (or env CALDAV_BASE_URL)"},"action":{"type":"string","enum":["list_calendars","find_events","create_event","parse_ics","parse_vcard"]},"calendar_href":{"type":"string"},"start_iso":{"type":"string"},"end_iso":{"type":"string"},"summary":{"type":"string"},"raw_ics":{"type":"string"},"raw_vcard":{"type":"string"},"approved":{"type":"boolean","default":false}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
