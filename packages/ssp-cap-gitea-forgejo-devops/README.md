# 私有化 Gitea / Forgejo 代码托管与研发协作自动化服务 (`ssp-cap-gitea-forgejo-devops`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 Gitea API v1 服务完成。

## 能力概述

零外部 npm 依赖的 Gitea / Forgejo 私有化研发协作服务：
- `gitea_repo_inspect`：版本/风味检测（Gitea vs Forgejo）、仓库信息、PR 列表与 Diff、Issue/Release 查询、分支保护审计
- `gitea_issue_pr_action`：创建 Issue（自动写入审计台账）、Issue 模板质检、PR 评审、合并门禁评估、CI 失败日志根因分析与脱敏、Webhook HMAC-SHA256 常量时间验签

## 多租户隔离与安全

- API 持久化缓存位于 `<dataDir>/api-cache/<sha256>.json`，变更审计位于 `<dataDir>/hub-audit.jsonl`，绝不写入宿主机主目录或落盘原始 Token。
- 通过环境变量注入 `GITEA_BASE_URL`、`GITEA_TOKEN`（及可选 `GITEA_WEBHOOK_SECRET`）。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
GITEA_BASE_URL=https://git.example.com GITEA_TOKEN=gitea_xxx \
  node bin/cli.mjs --tool gitea_repo_inspect --data /tmp/tenant-a \
  --input '{"owner":"team","repo":"core","action":"list_prs"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
