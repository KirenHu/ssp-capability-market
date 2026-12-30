# SPDX 布尔表达式许可证合规判定与软件物料清单（SBOM）生成引擎

- **SSP 服务编号**：`ssp-cap-spdx-license-sbom-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、纯离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **SPDX 2.3 布尔表达式求解**：递归下降解析括号嵌套、`AND`/优先级高于 `OR`、`WITH` 链接例外与常见遗留写法，准确区分双许可（如 `MIT OR GPL-3.0-only` 可按 MIT 准入）与强制并集（`MIT AND GPL-3.0-only` 阻断）。
2. **多生态依赖与锁文件采集**：离线扫描仓库内的 npm（`package-lock.json` / `package.json` / `node_modules`）、Python（`.venv` `dist-info/METADATA` / `requirements.txt` / `pyproject.toml`）与 Rust Cargo（`Cargo.lock` / `Cargo.toml`）。
3. **跨包冲突与标准产物生成**：自动检出 Apache-2.0 与 GPL-2.0-only 冲突及 AGPL/SSPL 网络传染风险，并一键输出标准 SPDX 2.3 JSON SBOM 与 `THIRD_PARTY_NOTICES.md`。

### 适用边界与上游修复
- **适用边界**：静态离线审计本地清单与锁文件；缺失许可证声明的组件将显式标为 `NOASSERTION` 并触发合规复核/阻断，不做静默放行。
- **上游修复**：剥离宿主机目录与 `process.cwd()` 硬编码；清理输出产物中的外部工具标识；对损坏清单文件输出结构化 `warnings` 而不中断同仓库内其他生态的 Copyleft 风险检出；补强路径 realpath 符号链接逃逸校验与策略别名映射。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 仓库扫描目录及 SBOM/声明输出路径严格限定在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱内，任何路径穿越或逃逸符号链接均返回 `E_SANDBOX_VIOLATION`。
- 对包名、版权声明等非信任元数据执行提示注入特征扫描并在 `prompt_injection_flags` 中显式上报。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool evaluate_spdx_expression --data /path/to/tenant_data \
  --input '{"expression":"(MIT OR GPL-3.0-only)","policy":"commercial-permissive"}'
node bin/cli.mjs --tool audit_repo_licenses_sbom --data /path/to/tenant_data \
  --input '{"repo_dir":"my-repo","policy":"commercial-permissive","write_sbom_rel_path":"out/sbom.spdx.json"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
