# Kubernetes 多集群安全巡检、工作负载诊断与受控运维服务 (`ssp-cap-k8s-multicluster-ops`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。所有双架构 Linux 容器测试（`linux/amd64`、`linux/arm64`，`--network=none`）均基于同进程 `127.0.0.1` 模拟 Kubernetes API Server 与沙箱内模拟 `kubectl` 脚本完成。

## 能力概述

零外部 npm 依赖的只读 Kubernetes 集群巡检服务，通过严格参数白名单、无 Shell 参数数组（`shell: false`）与字节上限截断（`BoundedText`）安全调用 `kubectl`：
- `validate_only`：纯校验租户 kubeconfig 隔离路径与资源/命名空间合法性
- `get` / `describe` / `logs` / `events` / `rollout_status`：受控只读资源与日志诊断

## 安全与隔离特性

- 默认 `allowMutations = false`、`allowExec = false`；严禁 `~/` 路径展开，绝不读取宿主机 `~/.kube/config` 或进程环境变量 `KUBECONFIG`。
- 全平台拦截 `.cmd`/`.bat` 批处理包装器；强制校验 namespace/resource/name 防止 `--flag` 注入；401/403 报错自动脱敏 Bearer Token。

## 快速使用

```bash
# 自检
node bin/cli.mjs --self-check --data /tmp/tenant-a

# 校验参数与沙箱内 kubeconfig
node bin/cli.mjs --tool k8s_validate_and_inspect --data /tmp/tenant-a \
  --input '{"kubeconfig_path":"kubeconfig.yaml","operation":"validate_only","namespace":"default","resource":"pods"}'

# 启动标准 stdio MCP 服务
node bin/mcp.mjs --data /tmp/tenant-a
```
