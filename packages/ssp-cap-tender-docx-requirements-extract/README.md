# 招标文件 DOCX 关键时间/保证金与标书组成抽取引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-tender-docx-requirements-extract`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`TRAVEL_EXPENSE_PROCUREMENT`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 JS 离线招标文件（.docx）关键时间节点、保证金要求、投标文件组成清单与中文/阿拉伯数字正副本份数抽取引擎，区分「未检索到」与「零元」，并生成结构化 RequirementsPack 与 Markdown 审计报告。

### 可用边界

适用于标准 OOXML .docx 招标主文件（<= 32 MiB）离线抽取与份数解析；不支持传统二进制 .doc 文件或纯扫描图片型 PDF。

### 已知局限

- 仅解析标准 OOXML .docx 招标主文件，不含后续澄清与补遗文件自动合并。
- 单文件读取及 word/document.xml 解压上限均为 32 MiB，超出将显式阻断以防 ZIP 炸弹 OOM。

### 上游缺陷修复与安全加固

1. 修复 rawDocxText 无上限调用 inflateRawSync 引发 DOCX ZIP 炸弹 OOM 的严重 DoS 漏洞，新增 32 MiB maxOutputLength 硬上限并校验 ZIP 中央目录偏移边界。
2. 修复 decodeEntities 对越界数值实体（如 &#x999999;）抛出 RangeError 导致整份原文回退丢失的缺陷。
3. 内联内置中立 Apache-2.0 解析组件 table-ingest-core@0.2.20 并保留完整许可文件，清除外部插件导入、技能加载及规则元数据中的宿主标识。

---

## 系统接口说明

### 暴露工具列表

- `extract_tender_docx_requirements`：Extract structured procurement tender essentials from a `.docx` tender document inside --data: key schedule dates (deadline/opening), bid deposit requirements, submission composition & copy counts (Arabic + Chinese numerals), missing-item audit, and RequirementsPack / Markdown report.
- `inspect_tender_copy_counts`：Parse Chinese/Arabic original and duplicate bid submission copy counts (e.g. `正本一份，副本四份`) and key dates from raw tender clauses without requiring a full .docx container.

### 多租户隔离与安全契约

- 无状态只读文档抽取服务，所有 .docx 文件路径均严格限定在 --data 沙箱内并实施文件与解压字节双上限保护。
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
node bin/cli.mjs --tool extract_tender_docx_requirements --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
