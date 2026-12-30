# 发版前多语言 SAST 安全审计、密钥泄露与供应链投毒综合扫描引擎

- **SSP 服务编号**：`ssp-cap-prerelease-sast-secret-scanner`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（自包含纯 JS 静态安全引擎、零外网依赖、零宿主命令执行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **密钥泄露扫描与自动脱敏**：内置 220+ 密钥规则识别 AWS/GitHub/私钥等硬编码凭据，并在 JSON 报告中自动掩码脱敏，防止日志二次泄露。
2. **供应链与生命周期钩子门禁**：检出恶意 `postinstall`/`preinstall` 远程执行钩子、npm/PyPI 仿冒包、幻觉包以及 GPL/AGPL 等高风险许可证。
3. **多语言静态 AST SAST 审计**：离线检测 JS/TS/Python/Go 中的危险 `eval`、命令注入、XSS 等高危代码模式，确定性输出 `GO` / `NO-GO` 发版门禁判定，不受源码注释中提示注入文本干扰。

### 适用边界与上游修复
- **已知边界**：上游 `sbom` 与原生 `certificate` 子命令属于 Pro 特性，本离线封装完整运行免费无头 `scan`、`secrets`、`deps`，并在 `certificate` 模式下基于免费 `scan --json` 确定性生成发版门禁摘要。
- **上游修复**：彻底剥离 Web/桌面/安装器壳层并清理内置核心中全部宿主命名；将状态目录强制隔离在租户 `--data/.state`；完整归档 22 个内置组件与规则库许可证原文。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- `repo_path` 严格限定在 `--data <tenant_dir>` 沙箱内，执行前递归校验符号链接并拦截路径穿越（`E_SANDBOX_VIOLATION`），所有状态写入 `<dataDir>/.state`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool scan_release_security --data /path/to/tenant_data \
  --input '{"repo_path":"my-repo","mode":"scan"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
