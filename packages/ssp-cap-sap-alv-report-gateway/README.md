# SAP ERP ALV 报表目录查询、选择屏幕校验与执行网关

- **SSP 服务编号**：`ssp-cap-sap-alv-report-gateway`
- **能力池 / 优先级**：B 池（需注入外部系统凭据）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **受权目录与选择屏幕强校验**：对接 SAP ICF 报表接口（`AI_RPT_CATALOG` / `AI_RPT_META` / `AI_RPT_RUN`），执行报表前先校验当前用户事务码授权与选择屏幕参数定义（单值 `P`、区间 `S` 的 `BT`/`NB` 上下界、必填项及 500 行上限）。
2. **零落盘内存凭据与自动脱敏**：认证凭据严格驻留内存且每次调用后自动擦除，绝不向磁盘写入 `connection.json` 明文密码；异常报文自动剥离明文密码与 Base64 Basic 认证头。
3. **响应流体积护栏与防提示注入**：流式读取 SAP JSON 响应并强制执行 8 MiB 上限与最大 10,000 行截断标记，对返回报表文本自动执行非信任提示注入扫描。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看标准工具与 Schema
node bin/cli.mjs --list-tools

# 查询本地网关状态
node bin/cli.mjs --tool sap_alv_report_execute --data /path/to/tenant_data \
  --input '{"action":"status"}'

# 查询已授权报表目录（通过环境变量注入 SAP_ALV_ENDPOINT/SAP_ALV_USER/SAP_ALV_PASSWORD/SAP_ALV_CLIENT）
node bin/cli.mjs --tool sap_alv_report_execute --data /path/to/tenant_data \
  --input '{"action":"catalog"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过本机 `127.0.0.1` 回环模拟 SAP ICF 服务端验证完整协议流、Basic 认证脱敏、超限拦截与 500 HTML 短转储处理。
- **上游核心修复**：彻底修复原版 `service.js` 将明文 `password` 写入 `./connection.json` 的高危泄露缺陷（强制默认 `settingsFile = null` 且从读写逻辑删除 `password` 落盘）。
