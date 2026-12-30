# DolphinDB分布式时序库查询服务 (`ssp-cap-dolphindb-rest-query-service`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-dolphindb-rest-query-service`
- **业务域**：`SQL_DATABASE_BI_ANALYTICS`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：面向 DolphinDB 分布式时序数据库 HTTP REST 接口（/api/login 与 /api/execute）的无状态查询引擎，原生保留 64 位长整型纳秒时间戳精度。
- **适用边界**：支持通过 DOLPHINDB_URL、DOLPHINDB_USER、DOLPHINDB_PASSWORD 执行带行数上限保护（最大 1000 行）的 DolphinDB 脚本查询、过期令牌单次自动重登及大整数防丢精度 JSON 解析。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟 DolphinDB REST API 完成，生产部署需由宿主注入租户 DOLPHINDB_URL / DOLPHINDB_USER / DOLPHINDB_PASSWORD。
  - 单次查询上限严格钳制在 MAX_ROWS=1000 行以内，Bearer Token 仅保存在进程内存中，零磁盘持久化。
  - 超过 IEEE-754 安全整数范围（2^53-1）的 64 位整数（如金融 Tick 纳秒时间戳）自动以精确十进制字符串返回。

## 面向系统的标准调用接口

### 环境与凭证注入

- `DOLPHINDB_URL`: DolphinDB HTTP REST 服务地址（必填或通过 `url` 注入，仅支持 `http://`/`https://`）。
- `DOLPHINDB_USER` / `DOLPHINDB_PASSWORD`: DolphinDB 查询账号与密码（仅内存登录使用，不落盘，错误自动脱敏）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool dolphindb_rest_query --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `dolphindb_rest_query`

Authenticate against DolphinDB HTTP REST API (/api/login) and execute bounded DolphinDB scripts (/api/execute) with 64-bit large-integer precision preservation.

- **输入 Schema**: `{"type":"object","required":["script"],"properties":{"url":{"type":"string","description":"DolphinDB REST URL (or env DOLPHINDB_URL)"},"script":{"type":"string"},"offset":{"type":"integer","minimum":0,"default":0},"limit":{"type":"integer","minimum":1,"maximum":1000,"default":100}}}`
- **输出 Schema**: `{"type":"object","required":["ok","rows"],"properties":{"ok":{"type":"boolean"},"total_rows":{"type":"integer"},"rows":{"type":"array","items":{"type":"object"}}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
