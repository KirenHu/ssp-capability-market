# Word 文档结构解析与保格式编辑引擎

- **SSP 服务编号**：`ssp-cap-docx-structured-editor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22 + Python 3.11（离线双架构 Linux wheels：`python-docx==1.2.0`、`lxml==6.2.1`、`typing-extensions==4.16.0`，零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **文档结构探查**：离线解析 `.docx` 文件，返回纸张/页边距设置、默认中英文字体、带精确段落索引与表格索引的文档大纲、页眉页脚与可填报表单槽位。
2. **原子保格式编辑**：对已有 `.docx` 执行全有或全无原子修改（文本替换、段落插删改、表格单元格更新、表格追加行、表单填充与沙箱内图片插入），任一操作越界或失败立即整批回滚，保持原文件完好且输出符合 Word/WPS OOXML 节点顺序规范。
3. **结构化规格生成**：从结构化 DocSpec JSON 创建包含中英文字体、标题层级、正文段落、格式化表格与沙箱内图片的 `.docx` 文件，并自动清洗 XML 1.0 非法控制字符与转义特殊符号。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 所有输入/输出 `.docx` 与 DocSpec 图片路径均在 Node 层与 Python 层（patched `blocks.py::resolve_image_path` + `--base-dir`）双重限定在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内。
- 强制拦截 `~` 家目录展开、相对路径穿越（`../../etc/passwd`）、越界绝对路径（`/etc/hosts`）、空字节与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。
- 对提取的文档段落与表格文本执行提示注入扫描，命中项记入 `prompt_injection_flags`。

### CLI 调用

```bash
# 运行环境、Python 离线依赖与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 创建 Word 文档
node bin/cli.mjs --tool create_docx_from_spec --data /path/to/tenant_data \
  --input '{"output_path":"docs/proposal.docx","spec":{"title":"项目方案","blocks":[{"type":"heading","level":1,"text":"项目背景"},{"type":"paragraph","text":"离线生成标准 Word 文档。"}]}}'

# 探查文档结构
node bin/cli.mjs --tool inspect_docx_structure --data /path/to/tenant_data \
  --input '{"docx_path":"docs/proposal.docx"}'

# 原子保格式编辑
node bin/cli.mjs --tool edit_docx_inplace --data /path/to/tenant_data \
  --input '{"input_path":"docs/proposal.docx","output_path":"docs/proposal_v2.docx","operations":[{"op":"replace_text","find":"离线生成","replace":"全离线确定性生成"}]}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **已知边界**：
  - 仅支持标准 `.docx`（OOXML Transitional），传入旧版二进制 `.doc`（OLE2）、损坏 ZIP 或 Strict Open XML 文件将显式报错并退出非零。
  - 不包含转 PDF 或页面截图渲染能力。
- **上游核心修复**：
  1. 修复上游 `blocks.py::resolve_image_path` 先执行 `Path(raw).expanduser()` 且未校验 `is_relative_to(base_dir)` 导致 DocSpec 图片块可任意读取宿主机文件的严重漏洞，全面拦截 `~`、越界绝对路径、`../` 穿越及逃逸符号链接。
  2. 移除 `inspector.py`、`editor.py`、`ooxml.py` 中的 `expanduser()` 调用，并剥离引入 27 个多余 PyPI 依赖的 `mcp_server.py`，以零依赖 Node MCP 入口 + 3 个精选双架构 wheel 实现极简离线交付。
