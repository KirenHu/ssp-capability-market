# 生物医药与专利多库证据核验引擎 (`ssp-cap-biomedical-evidence-verifier`)

## 面向产品的业务能力说明

- **核心能力**：面向生物医药与专利分析场景的零外部依赖确定性证据核验引擎，从文档或文本中提取 DOI、PMID、NCT 临床试验号、GEO/SRA 数据集号、UniProt 蛋白号及美国专利号，核验权威注册库记录、撤稿/关注声明与标题相似度，并输出带行内批注与可恢复审计账本的核验报告。
- **适用边界**：支持单租户 `--data` 目录隔离管理报告读取与审计账本（`bio-ledger`、`bio-reports`），内置 429/5xx 限流退避与 URL `api_key` 凭据脱敏。
- **已知限制**：
  - **仅本地模拟（未连接生产外部凭证）**：当前无网 Linux 双架构交付验收基于 `127.0.0.1` 环回模拟 Crossref/NCBI/ClinicalTrials/UniProt 注册库完成撤稿检测、标题防幻觉、限流重试及账本落盘验证；生产核验需外网访问与可选 `NCBI_API_KEY` / `PATENTSVIEW_API_KEY`。
  - 纯确定性注册库核验模式下，可选 LLM 语义比对模块默认跳过（`semantic_module_disabled`）。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --data /path/to/tenant-data --self-check
node bin/cli.mjs --data /path/to/tenant-data list-tools
node bin/cli.mjs --data /path/to/tenant-data call biomed_scan_and_verify_claims --input '{"action":"scan_report","report_text":"See PMID: 32074444 and NCT04280705."}'
```

### MCP (stdio) 调用

```bash
node bin/mcp.mjs --data /path/to/tenant-data
```

### 暴露工具：`biomed_scan_and_verify_claims`

- `action`: `scan_report` | `verify_identifier` | `run_verification_job` | `get_job_report`
- `report_path` / `report_text`: 相对 `--data` 沙箱目录的输入报告文件或纯文本内容
- `id_type` / `identifier` / `expected_title`: 单个标识符定向核验参数（支持 `doi`/`pmid`/`nct`/`uniprot`/`geo`/`sra`/`patent`）
- `job_id`: 审计任务编号（仅允许 `[A-Za-z0-9._-]`，严禁路径穿越）
- `registry_overrides`: 可选注册库主机地址重写映射，用于企业镜像或离线环回验证
