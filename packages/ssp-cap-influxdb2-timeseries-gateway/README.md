# InfluxDB时序数据库查询与写入服务

- **SSP 服务编号**：`ssp-cap-influxdb2-timeseries-gateway`
- **能力池 / 优先级**：B 池（需注入外部时序库配置与 Token）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **Schema 探查与 Flux 只读分析**：支持查询 InfluxDB 2.x Bucket、Measurement、Field、Tag 及 Tag Values，执行 Flux 时序查询（内置多表注解 CSV 解析与 `maxRows` 截断保护）及 Flux AST 静态语法校验。
2. **Flux 注入防护与双重写入门禁**：`fluxString()` 自动转义引号、反斜杠与换行符，防止测量名/标签名注入；写入 Line Protocol 默认关闭，须同时在沙箱配置开启 `allowWrite: true` 且显式传入 `approved: true`。
3. **环境变量凭据与沙箱隔离**：连接配置 JSON 严格限定在 `--data` 沙箱目录内读取，认证 Token 仅经环境变量（`tokenEnv`）读取且在 401/错误报文中自动脱敏。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查询本地连接状态
node bin/cli.mjs --tool influxdb2_query_and_schema --data /path/to/tenant_data \
  --input '{"action":"status"}'

# 执行 Flux 查询（配置位于 <dataDir>/influx-config.json）
node bin/cli.mjs --tool influxdb2_query_and_schema --data /path/to/tenant_data \
  --input '{"config_path":"influx-config.json","action":"query","flux":"from(bucket:\"metrics\") |> range(start:-1h)"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过 `127.0.0.1` 回环模拟 InfluxDB 2.x `/api/v2/*` 服务端验证 Flux 查询、写入门禁、Token 脱敏与多表 CSV 解析。
- **上游核心修复**：重命名服务标识并清理宿主环境变量名；配置读取收口至 `--data` 沙箱；强化写入双重审批门禁与异常 Token 脱敏。
