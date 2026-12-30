# 中文科研基金申报书预算算术与材料包核查引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-cn-grant-proposal-precheck`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖中文科研基金申报书（NSFC 等）结构清单、预算表算术一致性、跨文档经费核对、附件材料包扫描、身份证号 PII 泄露告警与资格自查问卷生成引擎。

### 可用边界

适用于 Markdown/纯文本申报书正文、预算表及附件材料目录的离线核查；不硬编码具体年度基金委间接经费比例上限，支持调用方传入带 asOf 日期的政策包进行校验。

### 已知局限

- 不内置硬编码年度间接经费上限百分比，仅校验算术勾稽与调用方显式提供的带 asOf 日期政策规则。
- 附件材料包扫描默认仅按文件名分类与 SHA-256 摘要，不解析扫描版 PDF 附件内部正文。

### 上游缺陷修复与安全加固

1. 将 lib/errors.js 的外部错误基类替换为零依赖原生 Error 子类 GrantError，并剥离外部宿主运行时封装实现 100% 零依赖无状态运行。
2. 替换 lib/report.js SARIF driver.name 与 11 个核心模块 JSDoc 中的旧包名标识，强制限定所有申报书与材料包目录于 --data 沙箱内并跳过外部符号链接。

---

## 系统接口说明

### 暴露工具列表

- `audit_grant_proposal_checklist`：Analyze a Chinese research grant proposal (Markdown/text inline or inside --data) against the 26-item NSFC starter checklist, detecting sections, scheme type, science attributes, duplicate headings, unresolved TODO/TBD placeholders, abstract length, and unredacted PRC ID-card PII.
- `audit_grant_budget_and_crosscheck`：Parse Chinese budget tables/lists (or structured items), verify direct + indirect + total arithmetic consistency (budget or lump-sum mode), and cross-check claimed totals in the proposal text against the budget sheet and optional materials pack directory.
- `generate_grant_eligibility_questionnaire`：Build a structured eligibility/quota self-check questionnaire (optionally augmented with a dated policy pack) and summarize answered vs unanswered required applicant facts.

### 多租户隔离与安全契约

- 无状态只读申报核查服务，所有申报书、预算文件与材料目录扫描均严格限制于 --data 沙箱目录内且绝不跟随符号链接。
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
node bin/cli.mjs --tool audit_grant_proposal_checklist --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
