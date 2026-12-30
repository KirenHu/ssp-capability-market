# 多源学术文献联邦检索与引用查询服务 (`ssp-cap-academic-literature-federated-search`)

## 面向产品的业务能力说明

- **核心能力**：零外部运行时依赖的学术文献联邦检索与引用解析服务，统一接入 OpenAlex、Crossref、arXiv、PubMed、EuropePMC 等学术数据源，提供 DOI/标题跨库去重、透明分源报错、原子化磁盘缓存及开放获取 PDF 安全校验。
- **适用边界**：严格区分外部数据源 HTTP 故障与正常空结果（永不将 406/500 伪装为空列表或写入缓存），缓存键严格剥离 `email` 与 `api_key` 等敏感参数，全部状态落在单租户 `--data` 目录内。
- **已知限制**：
  - **仅本地模拟（未连接生产外部凭证）**：当前无网 Linux 双架构交付验收基于 `127.0.0.1` 环回模拟 OpenAlex/Crossref/arXiv 服务验证联邦检索、去重、容错与零凭据缓存；生产环境查询需具备目标学术 API 网络访问及可选礼貌池邮箱/凭据。
  - 可选的 PDF 转 Markdown 功能依赖外部命令行工具，缺失时降级报告状态且不影响文献检索。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --data /path/to/tenant-data --self-check
node bin/cli.mjs --data /path/to/tenant-data list-tools
node bin/cli.mjs --data /path/to/tenant-data call academic_literature_search --input '{"action":"search","query":"attention mechanism","sources":["openalex","crossref"],"limit":5}'
```

### MCP (stdio) 调用

```bash
node bin/mcp.mjs --data /path/to/tenant-data
```

### 暴露工具：`academic_literature_search`

- `action`: `search` | `resolve_work` | `cache_stats` | `verify_oa_pdf`
- `query`: 检索关键词（`search` 必填非空）
- `sources`: 数据源数组（默认 `["openalex", "crossref"]`，支持 `arxiv`、`pubmed`、`europepmc` 等）
- `doi_or_id`: DOI、OpenAlex ID 或论文标题（`resolve_work` 使用）
- `pdf_path` / `url`: 相对 `--data` 沙箱的本地 PDF 路径或待检 OA PDF URL（`verify_oa_pdf` 使用）
- `endpoint_overrides`: 可选分源端点覆盖对象，支持内网镜像与环回模拟
