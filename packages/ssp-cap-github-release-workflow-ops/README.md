# GitHub / GHES 仓库、Actions 流水线与版本发布治理服务 (`ssp-cap-github-release-workflow-ops`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 GitHub REST v3 服务完成。

## 能力概述

零外部 npm 依赖的 GitHub / GHES 研发治理服务：
- `github_pr_and_issue_ops`：`list_pulls`、`get_pull`、`list_issues`、`create_issue`、`audit_token`
- `github_release_and_actions_ops`：`list_workflow_runs`、`list_releases`、`list_deployments`、`list_variables`、`generate_changelog`

## 幂等、安全与隔离

- 读请求（GET/HEAD）在 429/5xx 时按退避策略自动重试；写请求（POST/PUT/PATCH/DELETE）绝不自动重试，防止重复创建 Issue/Release。
- 凭据仅通过 `GITHUB_TOKEN` 与 `GITHUB_API_BASE_URL` 注入，审计台账 `<dataDir>/github-ops-audit.jsonl` 仅记录不可逆 SHA-256 指纹；所有错误响应自动脱敏原始 PAT。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
GITHUB_TOKEN=ghp_xxx node bin/cli.mjs --tool github_pr_and_issue_ops --data /tmp/tenant-a \
  --input '{"owner":"acme","repo":"app","action":"list_pulls"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
