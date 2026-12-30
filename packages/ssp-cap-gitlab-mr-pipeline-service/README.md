# GitLab 合并请求与 CI 流水线交付服务 (`ssp-cap-gitlab-mr-pipeline-service`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 GitLab API v4 服务完成。

## 能力概述

零外部 npm 依赖的 GitLab REST API v4 与本地仓库协同服务：
- `gitlab_mr_and_pipeline`：支持 `get_project`、`list_mrs`、`create_mr`、`get_pipeline`、`list_pipeline_jobs`、`get_job_trace`（自动编码嵌套命名空间路径与清理 ANSI 转义码）
- `gitlab_local_git_status`：检查租户 `--data` 沙箱内本地仓库分支与脏状态（缺 `git` 二进制时优雅返回 `E_GIT_UNAVAILABLE`）

## 凭据与多租户隔离

- 通过环境变量注入 `GITLAB_BASE_URL` 与 `GITLAB_TOKEN`；运行记录持久化于 `<dataDir>/gitlab-state`。
- 重定向上限 5 次；401/403 报错与远程 URL 自动脱敏敏感凭据；严格拦截路径穿越与符号链接逃逸。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
GITLAB_BASE_URL=https://gitlab.example.com GITLAB_TOKEN=glpat_xxx \
  node bin/cli.mjs --tool gitlab_mr_and_pipeline --data /tmp/tenant-a \
  --input '{"project_id":"org/team/app","action":"list_mrs"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
