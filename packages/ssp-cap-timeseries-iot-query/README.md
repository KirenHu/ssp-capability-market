# 时序数据库（IoT/工业监控）多引擎查询与仪表板编排服务 (`ssp-cap-timeseries-iot-query`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-timeseries-iot-query`
- **业务域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向工业物联网（IoT）时序数据库（TDengine / InfluxDB 3）的只读 SQL 词法校验、查询执行、JSONata 物模型转换与隔离 SQLite 状态存储服务。
- **适用边界**：支持只读时序 SQL 校验与执行、隔离 Worker 线程 JSONata 物模型脚本求值及租户级 SQLite 连接与报表元数据存储（Node 22 内置 node:sqlite，低版本 Node 22 可按需加 --experimental-sqlite）。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 严格只读 SQL 护栏，拒绝 DROP/DELETE/INSERT/ALTER/UPDATE 等写操作以及无界全表扫描。
  - 使用 Node 22 内置 node:sqlite（在 Node 22.24+ 默认免标志启用，旧版 Node 22 需 --experimental-sqlite）。

## 面向系统的标准调用接口

### 环境与凭证注入

- `TSDB_PASSWORD`: TDengine Basic 认证密码（运行时环境变量注入，不落盘）。
- `TSDB_TOKEN`: InfluxDB 3 Bearer 认证令牌（运行时环境变量注入，不落盘）。
- Node 运行参数：Node 22.24+ 原生支持 `node:sqlite`，若在早期 Node 22.5–22.20 环境运行请附带 `--experimental-sqlite`。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool timeseries_iot_query_and_report --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `timeseries_iot_query_and_report`

Validate and execute read-only time-series SQL queries against IoT database adapters (TDengine/InfluxDB/IoTDB HTTP), transform Thing-Model JSON via JSONata worker, and persist tenant reports inside --data SQLite.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["validate_sql","execute_query","eval_thing_model_jsonata","list_saved_connections","save_connection"]},"engine":{"type":"string","enum":["tdengine","influxdb","iotdb","http"],"default":"tdengine"},"endpoint":{"type":"string"},"database":{"type":"string","default":"iot"},"username":{"type":"string","default":"root"},"name":{"type":"string"},"sql":{"type":"string"},"jsonata_expr":{"type":"string"},"sample_payload":{"type":"object"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
