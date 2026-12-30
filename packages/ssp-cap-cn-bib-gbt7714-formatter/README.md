# 中文学术题录解析与 GB/T 7714 参考文献格式化引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-cn-bib-gbt7714-formatter`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`DETERMINISTIC_MATH_STATS_VALIDATION`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖中文学术题录解析与 GB/T 7714-2025 / GB/T 7714-2015 / APA 7th 参考文献格式化引擎，离线解析 CNKI RefWorks、NoteExpress、RIS、EndNote 与 BibTeX，并执行元数据完整性校验与确定性作者截断。

### 可用边界

适用于标准 CNKI RefWorks、NoteExpress、RIS、EndNote 与 BibTeX 文本题录；仅格式化输入中已存在的字段，不虚构缺失卷期页码或 DOI。

### 已知局限

- 不联网反查 DOI 或补全缺失元数据，对缺失字段或异常年份仅输出结构化校验告警。
- 非标定制题录格式可能需要先整理为标准 RIS/CNKI/BibTeX 标签格式。

### 上游缺陷修复与安全加固

1. 修复 lib/cite.js 中 apaAuthors 对单名西方作者（如 Plato）缺少 parts.length === 1 守卫导致输出悬空逗号 "Plato, " 的格式化缺陷。
2. 补齐 BibTeX 基础条目解析与 UTF-8 BOM/CRLF 归一化，清除所有核心模块 JSDoc 中的旧宿主命名残留。

---

## 系统接口说明

### 暴露工具列表

- `parse_and_validate_cn_bibliography`：Parse CNKI RefWorks, NoteExpress, RIS, EndNote, or BibTeX bibliography exports (inline or inside --data) into structured records and validate completeness (missing title/authors/journal, malformed DOI, impossible publication years, duplicates).
- `format_gbt7714_citations`：Format bibliographic records into GB/T 7714-2025 (default), GB/T 7714-2015, or APA 7th citation strings with deterministic author truncation (`等` / `et al.`) and DOI formatting.

### 多租户隔离与安全契约

- 无状态只读文本解析服务，所有可选题录文件读取严格限制在 --data 沙箱目录内。
- 所有读写路径必须落在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内；越界相对路径（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接统一返回 `E_SANDBOX_VIOLATION`。

### CLI 接口

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 输出完整能力清单
node bin/cli.mjs --manifest

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 调用指定工具
node bin/cli.mjs --tool parse_and_validate_cn_bibliography --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
