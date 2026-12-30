# 多格式文档纯 JS 解析与可定位证据锚点引擎

- **SSP 服务编号**：`ssp-cap-doc-evidence-anchor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（100% 纯 JavaScript，零外部运行时依赖、零 Poppler/Office/GUI 外部进程，完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **多格式纯 JS 离线解析**：离线提取 PDF 文本层、HTML/XHTML、LaTeX、Markdown 与纯文本文档的结构化文本、标题章节、段落与表格，绝不执行文档内嵌脚本或 LaTeX 宏。
2. **SHA-256 内容寻址与防篡改证据仓库**：为原文件字节与提取文本分别生成 `sha256:...` 不可变快照并落盘至单租户 `<dataDir>/.anchors/`，每次回溯引文或提取表格前重新计算 SHA-256 哈希，任意单字节篡改均会触发 `STORE_ERROR` 拒绝返回。
3. **可验证证据锚点与表格回溯**：按页码（`p.N`）、章节（`section`）、表格（`t.N`）与段落（`para.N`）输出精确字符偏移区间，支持按引文字符串或锚点标识精确回查原句及页码，以及对 HTML/LaTeX/Markdown 表格进行结构化回溯。
4. **失败关闭与非信任文档提示注入告警**：对加密 PDF、空文档及 ZIP/DOCX/ODT/EPUB 压缩容器显式失败关闭（绝不解压以防压缩炸弹）；自动检测隐藏或正文中企图劫持指令的提示注入文本，仅记入 `injection_warnings` 而不执行。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 所有待解析文档与本地 `.anchors/` 快照仓库严格限制在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 锚定文档并生成 SHA-256 内容寻址快照
node bin/cli.mjs --tool anchor_document --data /path/to/tenant_data \
  --input '{"file_path":"reports/contract.pdf"}'

# 按引文精确定位字符偏移与页码
node bin/cli.mjs --tool locate_evidence_anchor --data /path/to/tenant_data \
  --input '{"snapshot_id":"sha256:...","mode":"locate","query":"付款周期"}'

# 从已锚定 HTML/LaTeX/Markdown 文档中提取结构化表格
node bin/cli.mjs --tool locate_evidence_anchor --data /path/to/tenant_data \
  --input '{"snapshot_id":"sha256:...","mode":"tables"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：
  - 纯 JS 内置 PDF 解析器不提供图像 OCR 能力，纯扫描图像型 PDF 或缺失 `ToUnicode` 映射表的自定义 CID/Type3 字体会显式输出告警，需先交上游 OCR 处理。
  - PDF 表格不做启发式猜测重构，调用 `mode: "tables"` 返回空表与说明；HTML `<table>`、LaTeX `tabular` 与 Markdown 管道表格支持结构化提取。
  - ZIP/DOCX/ODT/EPUB/图片格式被显式拒绝且绝不解压。
- **上游修复**：
  1. 彻底剔除可选外部 `pdftotext` 子进程模块及其导入，消除 Poppler GPL 依赖风险，100% 锁定内置纯 JS 解析后端。
  2. 将内容寻址证据存储内核以纯 JS 内联至 `src/core/evidence-store-core/`，彻底去宿主耦合，并保留完整 Apache-2.0 原始许可文本。
  3. 统一在引文定位、锚点读取与表格回溯全部路径强制执行 SHA-256 快照字节防篡改校验，并接入单租户沙箱安全防护。
