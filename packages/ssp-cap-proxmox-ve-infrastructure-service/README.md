# Proxmox VE 虚拟化集群运维服务 (`ssp-cap-proxmox-ve-infrastructure-service`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 Proxmox VE `/api2/json/*` 服务完成。

## 能力概述

零外部 npm 依赖的 Proxmox VE 虚拟化基础设施客户端，提供两个工具：
- `pve_api_call`：调用 `/api2/json/*` 只读巡检接口（`/nodes`、`/cluster/resources`、`/nodes/:node/qemu` 等）及需审批确认的写接口（`approved=true`）
- `pve_storage_upload`：从租户 `--data` 目录安全读取 ISO 或容器模板并通过 multipart 上传至指定节点存储（需 `approved=true`）

## 安全与凭据注入

- 通过环境变量注入 `PVE_BASE_URL` 与 `PVE_API_TOKEN`（格式：`user@realm!tokenid=secret`）；严禁在 `base_url` 中内嵌账号密码。
- 所有 `POST`/`PUT`/`DELETE` 与存储上传均强制校验 `approved=true`，未批准直接返回 `E_APPROVAL_REQUIRED`；401/502 错误自动脱敏 Token 并容错解析非 JSON HTML 响应体。

## 快速使用

```bash
# 自检
node bin/cli.mjs --self-check --data /tmp/tenant-a

# 查看节点列表
PVE_BASE_URL=https://pve.example.com:8006 PVE_API_TOKEN='root@pam!ssp=secret' \
  node bin/cli.mjs --tool pve_api_call --data /tmp/tenant-a --input '{"api_path":"/nodes"}'

# 启动标准 stdio MCP 服务
node bin/mcp.mjs --data /tmp/tenant-a
```
