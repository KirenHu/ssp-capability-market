# Jira（Cloud v3 / Data Center v2）工单读写、ADF 转换与附件协同服务 (`ssp-cap-jira-adf-workflow-client`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 Jira v2/v3 服务完成。

## 能力概述

零外部 npm 依赖的企业级 Jira 协同客户端，同时支持 Jira Cloud（REST API v3 + Basic Auth + ADF 富文本）与 Jira Data Center（REST API v2 + Bearer PAT）：
- `check_access`：校验当前凭据身份与可见项目列表
- `get_issue`：拉取工单核心字段与分页评论（最多 200 条）并渲染为清晰摘要
- `post_comment`：发表评论（Cloud 自动转换为 ADF、Data Center 自动输出纯文本），支持从租户 `--data` 目录安全上传附件
- `convert_adf`：纯离线将 Markdown 转换为 Atlassian Document Format v1 JSON

## 凭据与安全约束

- 通过环境变量注入：`JIRA_SITE`、`JIRA_API_TOKEN`、`JIRA_EMAIL`（Cloud 必填，Data Center PAT 留空）。
- 禁止向非本地环回地址通过明文 `http://` 发送凭据；所有错误消息自动脱敏 Basic/Bearer 凭据；附件路径严格限制在 `--data` 沙箱目录内。

## 快速使用

```bash
# 自检
node bin/cli.mjs --self-check --data /tmp/tenant-a

# 离线 Markdown 转 ADF
node bin/cli.mjs --tool jira_issue_query_and_comment --data /tmp/tenant-a \
  --input '{"action":"convert_adf","text":"# 发布说明\n- 修复 **缓存穿透**"}'

# 启动标准 stdio MCP 服务
node bin/mcp.mjs --data /tmp/tenant-a
```
