# PRISMA 系统综述文献去重与筛选审计台账引擎

- **SSP 服务编号**：`ssp-cap-prisma-review-ledger`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`DETERMINISTIC_MATH_STATS_VALIDATION` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

PRISMA 2020 系统综述文献去重与筛选审计台账引擎：支持 RIS / BibTeX / CSL-JSON / CSV 离线导入与 DOI/arXiv/标题规范化去重、双审者标题摘要与全文筛选裁决、RoB2/ROBINS-I/GRADE 质量评价、防篡改 SHA-256 哈希链审计日志及 PRISMA 2020 流程图与证据表导出。

### 核心能力亮点

1. 协议管理与多格式文献去重导入（`prisma_init_and_import`）：支持 RIS、BibTeX、CSL-JSON、CSV，自动归一化 DOI/arXiv 识别重复条目并计入追加式哈希链账本。
2. 双审者筛选与质量评估（`prisma_screen_record`）：记录标题摘要/全文筛选决定与排除理由，所有操作不可原地篡改。
3. 防篡改核验与 PRISMA 2020 计算（`prisma_compute_flow_and_verify`）：验证完整 SHA-256 审计链并计算精确 PRISMA 2020 流转计数与证据表。

### 适用边界与已知局限

- **适用边界**：适用于离线系统综述文献筛选流程治理与可审计复核；所有台账与导出文件严格持久化在 --data/ledger 目录内。
- 采用确定性 DOI/PMID/arXiv 与规范化标题年份匹配去重，不发起在线 PubMed/CrossRef 元数据补全。

### 上游修复与安全加固

1. 剥离上游宿主入口、配置包装器与 TypeScript 源码，消除全部外部框架与 schema 依赖。
2. 以宿主中立包名 evidence-store-core@0.1.24（Apache-2.0）内联纯 JS 哈希链与规范化 JSON 工具模块，并随包附带完整 Apache-2.0 许可证文本。
3. 清理全部模块头注释中的宿主包名标识，并强制通过 --data 沙箱校验文献导入路径与账本根目录。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态防篡改本地文献账本，所有 JSONL 台账与 PRISMA 导出严格存储在 --data/ledger 内，外部文献导入路径强制受限于 --data 沙箱。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `prisma_init_and_import` | Initialize or revise a systematic-review protocol and import/deduplicate bibliographic records from RIS, BibTeX, CSL-JSON, or CSV files into the append-only hash-chained audit ledger. |
| `prisma_screen_record` | Record a title/abstract or full-text screening decision, resolve dual-reviewer conflict, or attach a RoB/GRADE quality assessment to a ledger record. |
| `prisma_compute_flow_and_verify` | Verify cryptographic hash-chain integrity of the screening ledger, compute exact PRISMA 2020 flow diagram counts, and export Markdown flow and evidence table into --data. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool prisma_init_and_import --data /path/to/tenant_data --input '{"protocol":{"title":"Systematic Review Demo"},"import_path":"refs.ris","format":"ris"}'
node bin/cli.mjs --tool prisma_compute_flow_and_verify --data /path/to/tenant_data --input '{"write_exports":true}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
