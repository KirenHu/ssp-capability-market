# GPUStack 企业 AI 算力集群管理、模型部署与压测运维服务 (`ssp-cap-gpustack-cluster-ops`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 GPUStack v1/v2 服务完成。

## 能力概述

零外部 npm 依赖的企业 GPUStack 集群管理与模型部署服务：
- `gpustack_cluster_inspect`：网关健康探测（`probe`）、Worker 节点/GPU 列表（`list_workers`）、模型列表（`list_models`）、实例状态（`list_model_instances`）、集群信息（`get_usage`）
- `gpustack_model_spec_and_deploy`：模型规格与后端参数校验（`validate_spec`）、受权限开关保护的模型部署（`deploy_model`）与扩缩容（`scale_model`）

## 安全与隔离特性

- 默认只读（`allow_writes=false`）且凭据仅通过 `GPUSTACK_API_KEY` 注入；支持租户沙箱内 AES-256-GCM 认证加密凭据库，篡改密文或认证标签立即报错拒绝。
- 响应流严格按 `maxResponseBytes` 中止防 OOM；所有 401/403 报错与审计日志自动脱敏已注册 API Key。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
GPUSTACK_URL=https://gpu.example.com GPUSTACK_API_KEY=gpustack_xxx \
  node bin/cli.mjs --tool gpustack_cluster_inspect --data /tmp/tenant-a --input '{"action":"list_models"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
