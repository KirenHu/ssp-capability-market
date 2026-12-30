# 多生态依赖锁文件解析与 OSV 实时 CVE 漏洞情报扫描服务

- **SSP 服务编号**：`ssp-cap-osv-lockfile-vuln-scanner`
- **能力池 / 优先级**：B 池（需对接外部 OSV 情报 API 或内网镜像）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **多语言生态锁文件离线解析**：覆盖 `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`requirements.txt`、`Pipfile.lock`、`poetry.lock`、`go.mod`、`Cargo.lock`、`pom.xml`、`gradle.lockfile`、`packages.lock.json`、`Gemfile.lock`，单个损坏锁文件自动隔离告警不中断全局扫描。
2. **OSV v1 批量分片查询与精准修复建议**：按 250 包/批自动切片查询 `/v1/querybatch` 并回查 `/v1/vulns/:id`，结合 SemVer 预发布区间计算受影响范围与最早修复版本；瞬态 503 自动退避重试，持久失败显式标记 `all_failed: true` 绝不伪报 0 漏洞。
3. **沙箱安全边界**：强制拦截路径穿越，自动跳过指向沙箱外部的符号链接，并对漏洞描述执行提示注入检测。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 扫描工作区锁文件（可通过 osv_base_url 或 OSV_API_BASE 指向内网镜像）
node bin/cli.mjs --tool osv_scan_lockfiles --data /path/to/tenant_data \
  --input '{"repo_dir":"repo","min_severity":"medium"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过 `127.0.0.1` 回环模拟 OSV v1 API 完成多生态解析、251 包分片、503 重试与 500 故障暴露验证。
- **上游核心修复**：剥离 4 个宿主依赖实现零依赖运行；开放 `batchUrl` / `vulnBaseUrl` 端点覆盖；强化损坏文件隔离与逃逸符号链接跳过保护。
