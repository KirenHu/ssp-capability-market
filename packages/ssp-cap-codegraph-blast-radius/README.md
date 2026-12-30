# 多语言代码依赖图谱与变更爆炸半径影响面分析引擎

- **SSP 服务编号**：`ssp-cap-codegraph-blast-radius`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（自包含纯 JS CJS 分析核心、零外网依赖、零本地 Web 服务，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **多语言依赖图谱索引**：离线解析 TS/JS/Python/Go/Rust 模块导入、符号导出、路由、表名及测试覆盖。
2. **变更爆炸半径评估**：按目标文件或符号反向追踪 N-hop 受影响生产模块、路由与覆盖测试，输出量化风险分与等级。
3. **Tarjan SCC 循环依赖审计**：精确检测多节点互引循环依赖（如 A→B→C→A）、分层违规与上帝模块，提供解环建议。

### 适用边界与上游修复
- **已知边界**：上游引擎在 `compute_blast_radius` 子命令中存在单状态目录 3 个不同目标的免费额度限制（重复查询同一目标不计次；`index_codebase_graph` 与 `audit_architecture_cycles` 完全无限次免费离线使用）。
- **上游修复**：剥离全部桌面 UI / 本地服务 / 宿主安装器逻辑；强制将状态缓存定向至租户沙箱 `<dataDir>/.state`；清理打包核心内残留外部宿主名称并补齐 8 个内联依赖完整许可证全文。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- `repo_path` 与 `target_file` 严格限定在 `--data <tenant_dir>` 沙箱内，执行前强制校验路径穿越与逃逸符号链接（`E_SANDBOX_VIOLATION`），所有内部状态写入 `<dataDir>/.state`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool index_codebase_graph --data /path/to/tenant_data \
  --input '{"repo_path":"my-repo","full":true}'
node bin/cli.mjs --tool audit_architecture_cycles --data /path/to/tenant_data \
  --input '{"repo_path":"my-repo","full":true}'
node bin/cli.mjs --tool compute_blast_radius --data /path/to/tenant_data \
  --input '{"repo_path":"my-repo","target_file":"src/core.js","full":true}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
