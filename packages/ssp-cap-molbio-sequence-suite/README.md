# 分子生物学序列计算、引物设计与克隆仿真工作台

- **SSP 服务编号**：`ssp-cap-molbio-sequence-suite`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

零外部依赖的分子生物学离线序列计算、PCR 引物与 CRISPR 向导 RNA 设计、双序列/多序列比对及 FASTQ 质控修剪工作台：覆盖 43 个闭环计算模块，涵盖 GC%/Tm/分子量计算、六框 ORF 翻译、限制性内切酶切、GFF3/BED 导出、近邻热力学引物与 TaqMan 探针设计、Cas9/Cas12a 脱靶评分及 Smith-Waterman/MSA 比对。

### 核心能力亮点

1. 序列综合分析（`analyze_dna_sequence`）：支持 IUPAC 简并碱基组成、近邻热力学 Tm、反向互补、六框 ORF 翻译、限制性酶切位点及 GFF3/BED 特征导出。
2. 引物与 CRISPR 设计（`design_pcr_primers_and_crispr`）：支持 PCR 引物、TaqMan 探针与 Cas9/Cas12a gRNA 离线打分设计。
3. 序列比对与 FASTQ 质控（`align_and_qc_sequences`）：支持 Smith-Waterman 局部比对（内置 50M 单元格防 OOM 上限）、渐进式多序列比对及 FASTQ 质控/接头修剪。

### 适用边界与已知局限

- **适用边界**：适用于离线 DNA/RNA/蛋白质序列分析、引物/CRISPR 设计与 FASTQ 质控；已剥离在线 NCBI/UniProt/PubMed 抓取与桌面浏览器调用，强制全离线运行。
- 不包含在线 NCBI/UniProt/PubMed 数据库远程检索及本地桌面浏览器预览。
- 双序列动态规划比对强制 50,000,000 DP 单元格上限，防止超长序列导致二次方内存耗尽。

### 上游修复与安全加固

1. 剥离宿主适配层、桌面浏览器启动器、11kL 前端打包及联网文献抓取模块，保留全部 43 个纯离线零依赖计算模块。
2. 将全部 43 个模块头注释、GFF3/BED 导出 source 字段（sequence-ops.mjs）及引文工具名（papers.mjs）统一替换为宿主中立标识 molbio-sequence-suite。
3. 重命名 contamination.mjs 与 fastq-trim.mjs 中的 maxReadsHard 为 maxReadsCap，消除子串误触发风险。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线分子生物学计算引擎，所有可选 FASTA/FASTQ/GenBank 文件输入及导出路径严格限定在 --data 沙箱内，零外网访问。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `analyze_dna_sequence` | Compute DNA/RNA sequence composition (GC%, Tm, MW), reverse complement, 6-frame ORF translation, restriction-site digestion, and GFF3/BED feature export offline. |
| `design_pcr_primers_and_crispr` | Design PCR primers / TaqMan probes (nearest-neighbor thermodynamics, hairpin/dimer checks) or score CRISPR Cas9/Cas12a guide RNAs offline. |
| `align_and_qc_sequences` | Run pairwise/multiple sequence alignment (Needleman-Wunsch / Smith-Waterman / MSA) or FASTQ read quality-control and adapter trimming offline. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool analyze_dna_sequence --data /path/to/tenant_data --input '{"sequence":"ATGCGTACGTAGCTAGCTAG"}'
node bin/cli.mjs --tool align_and_qc_sequences --data /path/to/tenant_data --input '{"operation":"align","sequences":["ATGCGTACGT","ATGCGTTCGT"]}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
