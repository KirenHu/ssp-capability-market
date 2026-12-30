# SSP 企业级官方能力市场 · 标准服务能力资产库

面向 **SSP 企业 AI 服务平台**（多租户云端 SaaS + 私有化无头 Linux `x86_64` / `ARM64` 部署）的标准服务能力源码、离线发布包、自动化双架构实测框架与全量合规台账。

## 核心交付概览

| 维度 | 指标 | 说明 |
|---|---|---|
| **全市场普查基数** | **76,164 项** | 官方 616 项（0 保留）+ 8 大社区市场去重 75,548 项，覆盖 29 个企业业务大类 |
| **账目守恒关系** | **175 + 107 + 75,882 = 76,164** | 保留 **175** 项 + 同类源码择优合并 **107** 项 + 合规淘汰 **75,882** 项 |
| **能力双池结构** | **A 池 101 项 · B 池 74 项** | A 池开箱即用纯确定性处理（零外部账号）；B 池需外部系统凭证且具真实读写闭环 |
| **优先级分布** | **P0 66 · P1 83 · P2 26** | A 池 P0 35 项 + B 池 P0 31 项 |
| **多租户状态模型** | **无状态 110 · 有状态 65** | 有状态能力均通过 `--data <tenant_dir>` 隔离，零桌面 Office / WPS / GUI 依赖 |
| **Linux 双架构断网实测** | **x86_64 175/175 · ARM64 175/175** | 真实 Docker `--network=none` 容器复验，单架构 635 项边界脏数据用例，修复上游缺陷 604 项 |
| **递归依赖许可合规** | **625 项全绿灯（0 待核）** | 仅允许 MIT / Apache-2.0 / BSD / ISC / PSF-2.0 / 0BSD / Unlicense / MIT-CMU，包内许可原文齐全 |
| **离线发布成品** | **175 份 `.tar.gz`（131.28 MiB）** | 纯 Node.js 155 项 + Node/Python 双架构 wheel 20 项，`dist/SHA256SUMS.txt` 全量校验 |

## 仓库目录结构

```text
.
├── packages/                 # 175 个独立标准服务目录（完整源码、manifest、CLI/MCP 入口、离线依赖、licenses、单测与双架构回执）
│   └── <service_id>/
│       ├── manifest.json     # 统一服务元数据（能力池、状态隔离、入参/出参契约、实测方式）
│       ├── README.md         # 分列「产品业务说明」与「系统标准调用接口」
│       ├── bin/
│       │   ├── cli.mjs       # 独立 CLI 入口（--self-check / --manifest / list-tools / call）
│       │   └── mcp.mjs       # 标准 MCP（stdio JSON-RPC 2.0）入口
│       ├── src/              # 已剥离第三方宿主与桌面依赖的纯业务源码
│       ├── vendor/           # 离线 Linux (x86_64 + ARM64) 依赖（node_modules / wheels）
│       ├── licenses/         # 主许可、逐依赖 LICENSE 原文、THIRD_PARTY_NOTICES.txt 与依赖清单 JSON
│       ├── tests/            # 可复现单测与高敏边界脏数据用例
│       └── test_results/     # 真实 linux/amd64 与 linux/arm64 断网容器实测回执 JSON
├── dist/                     # 175 份自包含离线发布包 (.tar.gz) 与 SHA256SUMS.txt
├── excel/
│   ├── SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx   # 3-Sheet 全量合规台账（总表 / 递归依赖 / 淘汰与合并去向）
│   ├── delivery_catalog_175.json                           # 175 项成品元数据与 SHA-256 索引
│   └── final_delivery_summary.json                         # 最终交付统计与校验摘要
├── spec/
│   ├── PACKAGE_CONTRACT.md   # SSP 标准服务包工程契约
│   ├── manifest.schema.json  # manifest.json JSON Schema
│   └── Dockerfile.runner     # 无头 Linux（Node 22 + Python 3.11 glibc）双架构实测基础镜像
├── harness/                  # 共享沙箱（sandbox.mjs）、MCP 封装（mcp_server.mjs）、依赖打包与双架构实测脚本
├── state/
│   ├── registry_state.jsonl.gz   # 76,164 项全量已审计基线状态台账（按 ID+版本 去重）
│   └── baseline_meta.json        # 基线守恒统计、SHA-256 校验与月度更新记录
├── pipeline/                 # 月度增量摄入与合规重算流水线（零重复审计、无增量零 Token）
│   ├── 01_harvest_and_diff.mjs   # 阶段一：官方/社区市场与 npm 索引拉取及 4 桶增量 Diff（0 Token）
│   ├── 02_static_hard_filter.mjs # 阶段二：死链/宿主耦合/非 Linux/纯提示词/递归许可硬过滤（0 Token）
│   ├── precheck_monthly.sh       # 月度定时预检门禁（有有效增量退出 0，无增量退出 10 跳过 LLM）
│   ├── 03_monthly_orchestrate.md # 阶段三：增量入库、双架构断网实测与月度 PR 作业手册
│   ├── build_baseline_state.mjs  # 基线状态构建与增量写回脚本
│   ├── generate_compliance_excel.py  # 3-Sheet 全量合规台账自动重算脚本
│   ├── audit-tools/              # 自包含静态与递归许可审计引擎（audit_package.mjs）
│   └── tests/test_monthly_pipeline.mjs # 端到端流水线自动化验收测试
└── reports/
    ├── executive-summary.html                 # 一页式管理汇报图（过程与真实储量）
    └── DSH全市场可复用能力储量报告与候选总账.md  # 阶段一全市场扫描与去重完整报告
```

## 快速使用与验证

### 1. 校验并解压离线服务包

```bash
# 校验 175 份离线发布包完整性
(cd dist && shasum -a 256 -c SHA256SUMS.txt)

# 解压任一服务包（以中文数电票解析查重为例）
tar -xzf dist/ssp-cap-cn-einvoice-expense-packer.tar.gz -C /tmp/
cd /tmp/ssp-cap-cn-einvoice-expense-packer
```

### 2. CLI 调用与租户隔离（`--data`）

每个服务包均提供统一 CLI 接口，所有文件读写严格限制在 `--data` 指定的租户隔离目录内（自动拦截 `../` 路径穿越与符号链接逃逸）：

```bash
# 自检与能力清单
node bin/cli.mjs --self-check --data /tmp/tenant-a
node bin/cli.mjs list-tools

# 执行具体工具（支持 JSON 字符串或 @文件 传参）
node bin/cli.mjs call <tool_name> --data /tmp/tenant-a --input '{"file":"sample.xml"}'
```

### 3. 标准 MCP（`stdio`）接入

```bash
node bin/mcp.mjs --data /tmp/tenant-a
```

支持标准 MCP JSON-RPC 2.0 握手与调用序列：`initialize` -> `notifications/initialized` -> `tools/list` -> `tools/call`。

### 4. 在真实 Linux 双架构（`x86_64` + `ARM64`）断网容器复验

```bash
# 构建无头 Linux 双架构实测镜像（Node 22 + Python 3.11，零桌面套件）
docker build --platform linux/amd64 -t ssp-linux-runner:amd64 -f spec/Dockerfile.runner spec
docker build --platform linux/arm64 -t ssp-linux-runner:arm64 -f spec/Dockerfile.runner spec

# 在 --network=none 断网容器内双架构复跑任一能力包
node harness/docker_dual_arch_test.mjs --pkg-dir packages/ssp-cap-cn-einvoice-expense-packer
```

## 实测方式与边界说明

- **A 池（开箱即用纯确定性处理，101 项）**：在断网 Linux 双架构容器内完成**真实端到端**输入处理、输出核验与高敏边界脏数据实测。
- **B 池（需外部系统授权，74 项）**：未连接生产外部账号，在断网 Linux 双架构容器内通过 `127.0.0.1` 环回模拟服务完成真实协议序列化、鉴权头/密钥脱敏与异常处理闭环测试，均在 `manifest.json`、各包 `README.md` 及 Excel 台账中明确标红为**仅本地模拟**。生产部署时按各包 `README.md` 注入企业系统端点与凭据即可启用。

## 24 个企业业务域储量分布（共 175 项）

| 业务域 | 规范枚举 | 保留数 | A 池 | B 池 | 核心 P0 |
|---|---|---:|---:|---:|---:|
| API / 测试 / DevOps 与云原生运维 | `API_OPENAPI_TEST_DEVOPS` | **27** | 4 | 23 | 13 |
| 企业协同办公 / 知识库与通用工作流 | `ENTERPRISE_CONNECTOR_WORKFLOW_UTIL` | **25** | 7 | 18 | 9 |
| 代码 AST / 质量审计与研发治理 | `CODE_AST_LINT_QUALITY` | **13** | 12 | 1 | 3 |
| 财务会计 / 资金估值与审计 | `FINANCE_ACCOUNTING_AUDIT` | **13** | 12 | 1 | 2 |
| 数据库 / SQL 防火墙与时序数仓 | `SQL_DATABASE_BI_ANALYTICS` | **11** | 4 | 7 | 4 |
| 垂直行业（医药科研 / 航空 / 应急 / 教育） | `VERTICAL_INDUSTRY_SCIENCE_EDU_MED` | **11** | 5 | 6 | 4 |
| 制造 / 供应链 / ERP 与工业物联网 | `MANUFACTURING_SCM_LOGISTICS_ERP` | **10** | 4 | 6 | 7 |
| 确定性数学 / 统计核算与循证分析 | `DETERMINISTIC_MATH_STATS_VALIDATION` | **8** | 8 | 0 | 3 |
| 音视频 / 图像取证与多媒体处理 | `MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE` | **8** | 4 | 4 | 1 |
| 安全 SAST / SBOM / DLP 与密码学 | `SECURITY_SAST_SBOM_CRYPTO` | **8** | 7 | 1 | 4 |
| 市场营销 / SEO-GEO 与发布治理 | `MARKETING_CONTENT_POSTER_DESIGN` | **7** | 4 | 3 | 0 |
| 结构化数据 ETL / 清洗与治理 | `DATA_ETL_PARQUET_CSV_JSON` | **6** | 6 | 0 | 1 |
| 工程图表 / 流程图 / EDA 与 CAD 渲染 | `DIAGRAM_MERMAID_CAD_RENDER` | **5** | 5 | 0 | 2 |
| 差旅报销与采购招投标比价 | `TRAVEL_EXPENSE_PROCUREMENT` | **5** | 5 | 0 | 3 |
| 法务合同 / 知产登记与主体尽调 | `LEGAL_CONTRACT_COMPLIANCE` | **4** | 2 | 2 | 1 |
| 人力资源 / 算薪考勤与劳动合规 | `HR_RECRUIT_PAYROLL_OA` | **3** | 3 | 0 | 1 |
| 文档转换 / 修订与排版校验 | `DOC_CONVERT_REDLINE_LAYOUT` | **2** | 1 | 1 | 0 |
| 电子表格（Excel）原生处理与对账 | `OFFICE_EXCEL_SPREADSHEET` | **2** | 2 | 0 | 2 |
| 财税 / 数电发票与跨境对账 | `TAX_EINVOICE_RECONCILIATION` | **2** | 2 | 0 | 2 |
| 复杂文档版面解析与 OCR | `OCR_DOCUMENT_PARSE` | **1** | 0 | 1 | 1 |
| 演示文稿（PPTX）生成与母版治理 | `OFFICE_PPT_SLIDES` | **1** | 1 | 0 | 1 |
| 文档（Word/DOCX）结构化编辑 | `OFFICE_WORD_DOCX` | **1** | 1 | 0 | 1 |
| 政企公文（GB/T 9704）与行政规范 | `OFFICIAL_DOC_GOV_ADMIN` | **1** | 1 | 0 | 0 |
| PDF / OFD 电子文档处理与锚点 | `PDF_OFD_PROCESSING` | **1** | 1 | 0 | 1 |
| **合计（24 个活跃业务域）** | — | **175** | **101** | **74** | **66** |

> 完整 175 项能力（含 P1 83 项、P2 26 项）、625 项递归依赖明细及 75,989 项淘汰与合并去向总账，请查阅 [`excel/SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx`](excel/SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx) 与 [`excel/delivery_catalog_175.json`](excel/delivery_catalog_175.json)。

## 核心 P0 能力速览（共 66 项）

### A 池 P0 · 开箱即用纯确定性处理（35 项，真实端到端实测）

| # | SSP 服务 ID | 服务名称 | 业务域 | 状态模型 | 运行栈 | 依赖数 |
|---:|---|---|---|---|---|---:|
| 1 | [`ssp-cap-png-visual-regression-diff`](packages/ssp-cap-png-visual-regression-diff/README.md) | PNG 界面视觉回归像素比对与 DOM 结构差异审计引擎 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | Node | 24 |
| 2 | [`ssp-cap-api-contract-drift-auditor`](packages/ssp-cap-api-contract-drift-auditor/README.md) | 全栈前后端 API 契约漂移与跨语言接口一致性审计引擎 | 代码 AST / 质量审计与研发治理 | 租户隔离存储 | Node | 18 |
| 3 | [`ssp-cap-codegraph-blast-radius`](packages/ssp-cap-codegraph-blast-radius/README.md) | 多语言代码依赖图谱与变更爆炸半径影响面分析引擎 | 代码 AST / 质量审计与研发治理 | 租户隔离存储 | Node | 8 |
| 4 | [`ssp-cap-data-quality-profiling`](packages/ssp-cap-data-quality-profiling/README.md) | 企业结构化数据质量剖析、规则清洗与契约校验引擎 | 结构化数据 ETL / 清洗与治理 | 租户隔离存储 | Node | 1 |
| 5 | [`ssp-cap-apa-statistics-auditor`](packages/ssp-cap-apa-statistics-auditor/README.md) | 科研与实验报告统计量（t/F/r/χ²/z）p 值一致性核验引擎 | 确定性数学 / 统计核算与循证分析 | 租户隔离存储 | Node | 1 |
| 6 | [`ssp-cap-exact-symbolic-finmath`](packages/ssp-cap-exact-symbolic-finmath/README.md) | 精确有理数、符号计算与金融工程引擎 | 确定性数学 / 统计核算与循证分析 | 租户隔离存储 | Node + Python | 3 |
| 7 | [`ssp-cap-meta-analysis-statistics`](packages/ssp-cap-meta-analysis-statistics/README.md) | 循证研究 Meta 分析效应量合并与异质性统计引擎 | 确定性数学 / 统计核算与循证分析 | 租户隔离存储 | Node | 1 |
| 8 | [`ssp-cap-eda-schematic-pcb`](packages/ssp-cap-eda-schematic-pcb/README.md) | 电子电路原理图、网表仿真与 PCB 规则校验引擎 | 工程图表 / 流程图 / EDA 与 CAD 渲染 | 租户隔离存储 | Node | 1 |
| 9 | [`ssp-cap-gbt1526-flowchart-svg`](packages/ssp-cap-gbt1526-flowchart-svg/README.md) | 国标 GB/T 1526 工程流程图纯矢量 SVG 编译渲染引擎 | 工程图表 / 流程图 / EDA 与 CAD 渲染 | 租户隔离存储 | Node | 1 |
| 10 | [`ssp-cap-crm-customer-data-ops`](packages/ssp-cap-crm-customer-data-ops/README.md) | 多源企业 CRM 客户清洗合并与 RFM 分层引擎 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | Node | 2 |
| 11 | [`ssp-cap-legacy-cjk-encoding-guardian`](packages/ssp-cap-legacy-cjk-encoding-guardian/README.md) | 多字符集文件无损检测与编辑引擎 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | Node | 3 |
| 12 | [`ssp-cap-qr-barcode-codec-engine`](packages/ssp-cap-qr-barcode-codec-engine/README.md) | 二维码与工业条码编解码引擎 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | Node | 35 |
| 13 | [`ssp-cap-credit-risk-rule-mining`](packages/ssp-cap-credit-risk-rule-mining/README.md) | 金融风控规则挖掘与并行 OR 规则树最优搜索 | 财务会计 / 资金估值与审计 | 租户隔离存储 | Node | 1 |
| 14 | [`ssp-cap-three-statement-tieout`](packages/ssp-cap-three-statement-tieout/README.md) | 财务三表勾稽核对与取证底稿引擎 | 财务会计 / 资金估值与审计 | 租户隔离存储 | Node | 1 |
| 15 | [`ssp-cap-cn-statutory-payroll-calc`](packages/ssp-cap-cn-statutory-payroll-calc/README.md) | 中国 12 城法定社保公积金与个税算薪核对引擎 | 人力资源 / 算薪考勤与劳动合规 | 租户隔离存储 | Node | 1 |
| 16 | [`ssp-cap-legal-brief-cite-verify`](packages/ssp-cap-legal-brief-cite-verify/README.md) | 法律与专利文书断言—原文逐字引文核验引擎 | 法务合同 / 知产登记与主体尽调 | 租户隔离存储 | Node | 1 |
| 17 | [`ssp-cap-pcb-dfm-gerber-verifier`](packages/ssp-cap-pcb-dfm-gerber-verifier/README.md) | PCB 电气核算与 Gerber 几何核验引擎 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | Node + Python | 2 |
| 18 | [`ssp-cap-media-container-binary-inspector`](packages/ssp-cap-media-container-binary-inspector/README.md) | 音视频容器与编码头无依赖解析引擎 | 音视频 / 图像取证与多媒体处理 | 租户隔离存储 | Node | 1 |
| 19 | [`ssp-cap-table-reconciler`](packages/ssp-cap-table-reconciler/README.md) | 跨工作簿主键对账与差异核查引擎 | 电子表格（Excel）原生处理与对账 | 租户隔离存储 | Node | 1 |
| 20 | [`ssp-cap-xlsx-native-engine`](packages/ssp-cap-xlsx-native-engine/README.md) | Excel 工作簿原生读写与公式计算引擎 | 电子表格（Excel）原生处理与对账 | 租户隔离存储 | Node | 1 |
| 21 | [`ssp-cap-pptx-deck-engine`](packages/ssp-cap-pptx-deck-engine/README.md) | PPT 演示文稿生成与企业母版品牌合规引擎 | 演示文稿（PPTX）生成与母版治理 | 租户隔离存储 | Node | 8 |
| 22 | [`ssp-cap-docx-structured-editor`](packages/ssp-cap-docx-structured-editor/README.md) | Word 文档结构解析与保格式编辑引擎 | 文档（Word/DOCX）结构化编辑 | 租户隔离存储 | Node + Python | 4 |
| 23 | [`ssp-cap-doc-evidence-anchor`](packages/ssp-cap-doc-evidence-anchor/README.md) | 多格式文档纯 JS 解析与可定位证据锚点引擎 | PDF / OFD 电子文档处理与锚点 | 租户隔离存储 | Node | 2 |
| 24 | [`ssp-cap-offline-pii-ooxml-dlp`](packages/ssp-cap-offline-pii-ooxml-dlp/README.md) | 企业离线 PII 隐私脱敏与 Office（DOCX/XLSX/PPTX）DLP 防泄露引擎 | 安全 SAST / SBOM / DLP 与密码学 | 租户隔离存储 | Node | 1 |
| 25 | [`ssp-cap-prerelease-sast-secret-scanner`](packages/ssp-cap-prerelease-sast-secret-scanner/README.md) | 发版前多语言 SAST 安全审计、密钥泄露与供应链投毒综合扫描引擎 | 安全 SAST / SBOM / DLP 与密码学 | 租户隔离存储 | Node | 22 |
| 26 | [`ssp-cap-spdx-license-sbom-auditor`](packages/ssp-cap-spdx-license-sbom-auditor/README.md) | SPDX 布尔表达式许可证合规判定与软件物料清单（SBOM）生成引擎 | 安全 SAST / SBOM / DLP 与密码学 | 租户隔离存储 | Node | 1 |
| 27 | [`ssp-cap-schema-er-migration-audit`](packages/ssp-cap-schema-er-migration-audit/README.md) | 数据库 Schema 解析、ER 血缘图谱与迁移风险审计引擎 | 数据库 / SQL 防火墙与时序数仓 | 租户隔离存储 | Node | 17 |
| 28 | [`ssp-cap-sql-ast-security-firewall`](packages/ssp-cap-sql-ast-security-firewall/README.md) | 多方言 SQL AST 安全校验与高危操作防火墙引擎 | 数据库 / SQL 防火墙与时序数仓 | 租户隔离存储 | Node | 3 |
| 29 | [`ssp-cap-cn-einvoice-expense-packer`](packages/ssp-cap-cn-einvoice-expense-packer/README.md) | 中文数电票（OFD/XML/PDF）解析查重、水单匹配与 A4 拼版报销引擎 | 财税 / 数电发票与跨境对账 | 租户隔离存储 | Node | 1 |
| 30 | [`ssp-cap-crossborder-fintax-reconcile`](packages/ssp-cap-crossborder-fintax-reconcile/README.md) | 跨境电商月结核对与对公回单算税引擎 | 财税 / 数电发票与跨境对账 | 租户隔离存储 | Node | 1 |
| 31 | [`ssp-cap-corporate-travel-recon`](packages/ssp-cap-corporate-travel-recon/README.md) | 企业差旅订单/发票/商旅卡三方对账引擎 | 差旅报销与采购招投标比价 | 租户隔离存储 | Node | 10 |
| 32 | [`ssp-cap-procurement-rfq-compare`](packages/ssp-cap-procurement-rfq-compare/README.md) | 采购多供应商多币种报价标准化比价引擎 | 差旅报销与采购招投标比价 | 租户隔离存储 | Node | 1 |
| 33 | [`ssp-cap-supplier-three-way-recon`](packages/ssp-cap-supplier-three-way-recon/README.md) | 采购三单匹配对账引擎（PO/送货单/发票） | 差旅报销与采购招投标比价 | 租户隔离存储 | Node | 10 |
| 34 | [`ssp-cap-sealed-evidence-report-verifier`](packages/ssp-cap-sealed-evidence-report-verifier/README.md) | 研究报告不可篡改证据账本与离线验真引擎 | 垂直行业（医药科研 / 航空 / 应急 / 教育） | 租户隔离存储 | Node | 1 |
| 35 | [`ssp-cap-structured-diagram-renderer`](packages/ssp-cap-structured-diagram-renderer/README.md) | 结构化技术图表确定性渲染与可读性校验引擎 | 垂直行业（医药科研 / 航空 / 应急 / 教育） | 租户隔离存储 | Node + Python | 1 |

### B 池 P0 · 外部系统授权读写闭环（31 项，仅本地模拟实测）

| # | SSP 服务 ID | 服务名称 | 业务域 | 状态模型 | 依赖数 | 实测标注 |
|---:|---|---|---|---|---:|---|
| 1 | [`ssp-cap-gitea-forgejo-devops`](packages/ssp-cap-gitea-forgejo-devops/README.md) | 私有化 Gitea / Forgejo 代码托管与研发协作自动化服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 2 | [`ssp-cap-github-release-workflow-ops`](packages/ssp-cap-github-release-workflow-ops/README.md) | GitHub / GHES 仓库、Actions 流水线与版本发布治理服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 3 | [`ssp-cap-gitlab-mr-pipeline-service`](packages/ssp-cap-gitlab-mr-pipeline-service/README.md) | GitLab 合并请求与 CI 流水线交付服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 4 | [`ssp-cap-gpustack-cluster-ops`](packages/ssp-cap-gpustack-cluster-ops/README.md) | GPUStack 企业 AI 算力集群管理、模型部署与压测运维服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 5 | [`ssp-cap-jenkins-gated-release-ops`](packages/ssp-cap-jenkins-gated-release-ops/README.md) | Jenkins CI/CD 流水线构建查询与门禁发版控制服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 1 | 仅本地模拟 |
| 6 | [`ssp-cap-jira-adf-workflow-client`](packages/ssp-cap-jira-adf-workflow-client/README.md) | Jira（Cloud v3 / Data Center v2）工单读写、ADF 转换与附件协同服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 7 | [`ssp-cap-k8s-multicluster-ops`](packages/ssp-cap-k8s-multicluster-ops/README.md) | Kubernetes 多集群安全巡检、工作负载诊断与受控运维服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 8 | [`ssp-cap-php-openapi-apifox-sync`](packages/ssp-cap-php-openapi-apifox-sync/README.md) | PHP 框架 AST 接口文档提取、OpenAPI 3.0 校验与 Apifox 同步服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 10 | 仅本地模拟 |
| 9 | [`ssp-cap-prom-loki-otel-observability`](packages/ssp-cap-prom-loki-otel-observability/README.md) | Prometheus / Loki / OpenTelemetry 云原生可观测性查询诊断服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 10 | [`ssp-cap-proxmox-ve-infrastructure-service`](packages/ssp-cap-proxmox-ve-infrastructure-service/README.md) | Proxmox VE 虚拟化集群运维服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 0 | 仅本地模拟 |
| 11 | [`ssp-cap-ssh-remote-ops-gateway`](packages/ssp-cap-ssh-remote-ops-gateway/README.md) | SSH远程主机连接池与安全运维引擎 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 6 | 仅本地模拟 |
| 12 | [`ssp-cap-zentao-pm-lifecycle-service`](packages/ssp-cap-zentao-pm-lifecycle-service/README.md) | 禅道项目管理与缺陷流转服务 | API / 测试 / DevOps 与云原生运维 | 租户隔离存储 | 121 | 仅本地模拟 |
| 13 | [`ssp-cap-sap-abap-shadow-diff`](packages/ssp-cap-sap-abap-shadow-diff/README.md) | SAP ABAP 对象拉取、影子比对与跨环境传输差异分析服务 | 代码 AST / 质量审计与研发治理 | 租户隔离存储 | 2 | 仅本地模拟 |
| 14 | [`ssp-cap-enterprise-mail-gateway`](packages/ssp-cap-enterprise-mail-gateway/README.md) | 企业多协议邮件（IMAP/SMTP/Microsoft Graph）读写与草稿协同服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 64 | 仅本地模拟 |
| 15 | [`ssp-cap-feishu-cloud-docs`](packages/ssp-cap-feishu-cloud-docs/README.md) | 飞书云文档、电子表格与多维表格协同读写服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 1 | 仅本地模拟 |
| 16 | [`ssp-cap-notion-workspace-knowledge-service`](packages/ssp-cap-notion-workspace-knowledge-service/README.md) | Notion 企业知识库同步与全文检索服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 2 | 仅本地模拟 |
| 17 | [`ssp-cap-slack-workspace-messaging-service`](packages/ssp-cap-slack-workspace-messaging-service/README.md) | Slack 企业工作区消息与文件协作服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 17 | 仅本地模拟 |
| 18 | [`ssp-cap-webdav-remote-storage-service`](packages/ssp-cap-webdav-remote-storage-service/README.md) | 通用 WebDAV 企业网盘与文件存取服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 1 | 仅本地模拟 |
| 19 | [`ssp-cap-weknora-kb-management-service`](packages/ssp-cap-weknora-kb-management-service/README.md) | WeKnora 企业知识库管理与入库服务 | 企业协同办公 / 知识库与通用工作流 | 租户隔离存储 | 1 | 仅本地模拟 |
| 20 | [`ssp-cap-dynamics365-dataverse-ops`](packages/ssp-cap-dynamics365-dataverse-ops/README.md) | Microsoft Dynamics 365 / Dataverse 企业治理与安全运维服务 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 1 | 仅本地模拟 |
| 21 | [`ssp-cap-enterprise-erp-bidirectional-bridge`](packages/ssp-cap-enterprise-erp-bidirectional-bridge/README.md) | 企业 ERP 双向集成服务（Odoo/HTTP 网关与审批回写） | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 1 | 仅本地模拟 |
| 22 | [`ssp-cap-iot-mqtt-messaging-service`](packages/ssp-cap-iot-mqtt-messaging-service/README.md) | 工业物联网 MQTT 消息收发与代理服务 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 53 | 仅本地模拟 |
| 23 | [`ssp-cap-kingdee-k3cloud-erp-service`](packages/ssp-cap-kingdee-k3cloud-erp-service/README.md) | 金蝶云星空 ERP 业务单据接口服务 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 1 | 仅本地模拟 |
| 24 | [`ssp-cap-lcsc-electronic-bom-sourcing-service`](packages/ssp-cap-lcsc-electronic-bom-sourcing-service/README.md) | 立创商城电子元器件选型与 BOM 成本核验服务 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 1 | 仅本地模拟 |
| 25 | [`ssp-cap-sap-alv-report-gateway`](packages/ssp-cap-sap-alv-report-gateway/README.md) | SAP ERP ALV 报表目录查询、选择屏幕校验与执行网关 | 制造 / 供应链 / ERP 与工业物联网 | 租户隔离存储 | 1 | 仅本地模拟 |
| 26 | [`ssp-cap-mineru-doc-ocr-parser`](packages/ssp-cap-mineru-doc-ocr-parser/README.md) | MinerU 复杂文档版面解析与公式表格 OCR 服务 | 复杂文档版面解析与 OCR | 租户隔离存储 | 1 | 仅本地模拟 |
| 27 | [`ssp-cap-osv-lockfile-vuln-scanner`](packages/ssp-cap-osv-lockfile-vuln-scanner/README.md) | 多生态依赖锁文件解析与 OSV 实时 CVE 漏洞情报扫描服务 | 安全 SAST / SBOM / DLP 与密码学 | 租户隔离存储 | 1 | 仅本地模拟 |
| 28 | [`ssp-cap-influxdb2-timeseries-gateway`](packages/ssp-cap-influxdb2-timeseries-gateway/README.md) | InfluxDB时序数据库查询与写入服务 | 数据库 / SQL 防火墙与时序数仓 | 租户隔离存储 | 1 | 仅本地模拟 |
| 29 | [`ssp-cap-multi-rdbms-explorer`](packages/ssp-cap-multi-rdbms-explorer/README.md) | 多关系型数据库只读元数据探查与受控 SQL 查询服务 | 数据库 / SQL 防火墙与时序数仓 | 租户隔离存储 | 1 | 仅本地模拟 |
| 30 | [`ssp-cap-academic-literature-federated-search`](packages/ssp-cap-academic-literature-federated-search/README.md) | 多源学术文献联邦检索与引用查询服务 | 垂直行业（医药科研 / 航空 / 应急 / 教育） | 租户隔离存储 | 1 | 仅本地模拟 |
| 31 | [`ssp-cap-biomedical-evidence-verifier`](packages/ssp-cap-biomedical-evidence-verifier/README.md) | 生物医药与专利多库证据核验引擎 | 垂直行业（医药科研 / 航空 / 应急 / 教育） | 租户隔离存储 | 1 | 仅本地模拟 |

## 开源许可与商用合规声明

- 本仓库纳管的 175 项标准能力及全部 625 项直接与传递依赖均已核验为宽松商用开源协议（MIT / Apache-2.0 / BSD-2-Clause / BSD-3-Clause / ISC / PSF-2.0 / 0BSD / Unlicense / MIT-CMU），**零 GPL / AGPL / LGPL / MPL / 非商用 / 闭源依赖，零“待核”项**。
- 每个独立服务包的 `licenses/` 目录下均完整随包附带主协议原文（`LICENSE`）、第三方汇总声明（`THIRD_PARTY_NOTICES.txt`）、逐依赖协议文件（`licenses/deps/`）及机器可审计清单（`recursive_deps_manifest.json`）。

## 月度增量更新流程

本仓库内置自包含的**「代码优先、模型兜底」月度增量更新流水线**（`pipeline/` + `state/`），每月定期拉取上游生态增量，仅对净新增包、可修复项的新版本与已保留白名单的版本升级触发评估，绝不重复审计历史存量。

### 三阶段流水线与零消耗去重

1. **阶段一 · 索引拉取与基线 Diff（`pipeline/01_harvest_and_diff.mjs`，0 LLM Token）**
   - 加载 `state/registry_state.jsonl.gz` 全量已审计基线（当前 **76,164** 项唯一 ID，守恒：`175` 保留 + `107` 合并 + `75,882` 淘汰）。
   - 并行拉取官方源、社区市场与 npm 索引，按规范 ID 与版本号分为 4 桶：
     - `unchanged_skipped`：同 ID 同版本（或永久淘汰项的版本更新）直接跳过，**零下载、零审计、零 Token**；
     - `whitelist_version_bumps`：已保留能力（175 项）的上游新版本；
     - `former_elim_recheck`：曾因可修复原因（如缺失 LICENSE 或单个依赖协议）淘汰且发布了新版本的包；
     - `brand_new`：基线未收录的全新包。
2. **阶段二 · 静态硬过滤与递归许可审计（`pipeline/02_static_hard_filter.mjs`，0 LLM Token）**
   - 仅处理非跳过增量，自动淘汰死链/空包、DSH/Cordis 宿主 UI 与平台底座、macOS/Windows/本地 Office/WPS 依赖、纯提示词壳，并通过 `pipeline/audit-tools/audit_package.mjs` 执行递归依赖商用许可校验。
   - 输出守恒判决 `hard_filter_results.json` 与极简候选清单 `shortlist_for_llm.json`。
3. **阶段三 · 门禁触发、双架构实测与月度 PR（`pipeline/precheck_monthly.sh` -> `pipeline/03_monthly_orchestrate.md`）**
   - 每月定时任务先执行 `pipeline/precheck_monthly.sh`：
     - 退出码 **`10`**：无通过硬过滤的新增候选且无白名单升级，自动跳过模型调用（**0 LLM Token**）；
     - 退出码 **`0`**：存在有效增量，按 `pipeline/03_monthly_orchestrate.md` 执行 85 分 LLM 替代评估、横向去重、Linux `x86_64`/`ARM64` 断网容器实测、将全部新审计结果写回 `state/registry_state.jsonl.gz`、重算 3-Sheet 合规 Excel，并提交 `monthly/YYYY-MM` PR 等待人工合并（永不自动合并）。

### 常用命令

```bash
# 运行月度预检（默认输出至 .monthly-run/<YYYY-MM>/；无增量返回退出码 10）
bash pipeline/precheck_monthly.sh

# 使用本地 Fixture 离线演练预检门禁
bash pipeline/precheck_monthly.sh --fixture path/to/delta_fixture.json

# 运行流水线自动化验收测试（基线守恒 + 零增量跳过 + 混合增量硬过滤）
node pipeline/tests/test_monthly_pipeline.mjs

# 基于 state/registry_state.jsonl.gz 与 packages/ 重算 3-Sheet 合规 Excel 台账
python3 pipeline/generate_compliance_excel.py --strict-packaged --verify-readback
```
