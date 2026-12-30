# Prometheus / Loki / OpenTelemetry 云原生可观测性查询诊断服务 (`ssp-cap-prom-loki-otel-observability`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟可观测性服务完成。

## 能力概述

面向企业云原生运维场景的无状态可观测性查询服务（零外部 npm 依赖），通过统一 CLI 与标准 stdio MCP 提供：
- **Prometheus / VictoriaMetrics**：PromQL 即时查询（`query_instant`）与区间查询（`query_range`）
- **Loki / VictoriaLogs**：LogQL 日志区间查询与条目上限控制
- **Tempo / Jaeger**：按 `trace_id` 精确查链路（自动 URL 编码防路径穿越）或按服务检索链路
- **Alertmanager v2**：活动告警列表查询与 Webhook v4 载荷标准化

## 安全与多租户隔离

- **传输安全**：强制 HTTPS（仅本地环回 `127.0.0.1`/`localhost`/`[::1]` 允许明文 HTTP），拒绝 `file://` 等非法协议与 URL 内嵌账号密码。
- **凭据注入与脱敏**：通过环境变量 `OBS_BEARER_TOKEN`、`OBS_BASIC_USER`/`OBS_BASIC_PASS`、`OBS_API_KEY`、`OBS_ORG_ID` 注入；所有 HTTP 报错与异常栈均自动将密钥脱敏为 `[REDACTED]`。
- **防 OOM 与提示注入防护**：单次响应流式检测并硬限制为 5MB（`MAX_RESPONSE_BYTES = 5242880`），对外部响应内容执行提示注入检测标记。

## 快速使用

```bash
# 自检
node bin/cli.mjs --self-check --data /tmp/tenant-a

# 查看工具清单
node bin/cli.mjs --list-tools

# 执行 PromQL 查询（需注入可访问端点与凭据）
OBS_BEARER_TOKEN=your_token node bin/cli.mjs \
  --tool observability_query_metrics_logs_traces \
  --data /tmp/tenant-a \
  --input '{"backend":"prometheus","endpoint":"https://prom.example.com","action":"query_instant","query":"up"}'

# 启动标准 stdio MCP 服务
node bin/mcp.mjs --data /tmp/tenant-a
```
