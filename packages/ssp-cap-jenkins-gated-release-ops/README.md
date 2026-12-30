# Jenkins CI/CD 流水线构建查询与门禁发版控制服务 (`ssp-cap-jenkins-gated-release-ops`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 Jenkins JSON API 与 CSRF Crumb 服务完成。

## 能力概述

离线内置 `zod@4.6.7`（完整 MIT 许可证归档）的 Jenkins CI/CD 构建巡检与审批门禁发版服务：
- `jenkins_job_and_build_inspect`：`list_jobs`、`get_job`、`get_build`、`console_log`（渐进式分段日志）、`list_activity`
- `jenkins_gated_build_trigger`：带自动 CSRF Crumb 获取与强制 `approved=true` 门禁的 `trigger_build` / `abort_build`

## 安全与多租户隔离

- 凭据通过 `JENKINS_BASE_URL`、`JENKINS_USERNAME`、`JENKINS_API_TOKEN` 注入；租户活动与绑定数据通过 Zod 校验后原子持久化于 `<dataDir>/jenkins-activity.json` 与 `<dataDir>/jenkins-bindings.json`。
- 禁止跟随 3xx 重定向避免跨源转发 Basic Authorization；401 报错自动脱敏 API Token；严格校验 Job 名称与参数名拦截 `../../scriptText` 与换行符注入。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
JENKINS_BASE_URL=https://ci.example.com JENKINS_USERNAME=bot JENKINS_API_TOKEN=tok \
  node bin/cli.mjs --tool jenkins_job_and_build_inspect --data /tmp/tenant-a --input '{"action":"list_jobs"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
