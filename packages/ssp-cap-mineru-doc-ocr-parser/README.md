# MinerU 复杂文档版面解析与公式表格 OCR 服务 (`ssp-cap-mineru-doc-ocr-parser`)

## 面向产品的业务能力说明

- **核心能力**：面向企业复杂版面 PDF、Word/PPT/Excel 与扫描图像的 OCR 版面解析服务，对接 MinerU v4 精准解析接口完成文件预签上传、批次状态轮询、页码分片规划、安全结果归档解压及 Markdown 提取。
- **适用边界**：支持单租户 `--data` 目录隔离管理解析产物，内置页码范围语法校验、文件扩展名白名单与防 Zip-Slip 归档解压校验，零外部 npm 运行时依赖。
- **已知限制**：
  - **仅本地模拟（未连接生产外部凭证）**：当前无网 Linux 双架构交付验收基于 `127.0.0.1` 环回模拟 MinerU v4 服务完成全流程与异常边界验证；生产调用需由部署方配置 `MINERU_API_TOKEN` 与网络访问权限。
  - 内置零依赖 ZIP 解压器支持标准 STORED/DEFLATE 归档，不支持加密或 ZIP64 超大归档。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --data /path/to/tenant-data --self-check
node bin/cli.mjs --data /path/to/tenant-data list-tools
MINERU_API_TOKEN=xxx node bin/cli.mjs --data /path/to/tenant-data call mineru_document_parse --input '{"action":"parse_file","file_path":"docs/sample.pdf","mode":"precision"}'
```

### MCP (stdio) 调用

```bash
node bin/mcp.mjs --data /path/to/tenant-data
```

### 暴露工具：`mineru_document_parse`

- `action`: `status` | `parse_file` | `poll_batch` | `parse_page_ranges` | `extract_zip_artifacts`
- `file_path`: 相对 `--data` 沙箱目录的本地文档或 ZIP 路径（严禁绝对路径、父目录穿越与符号链接逃逸）
- `base_url`: 可选 MinerU API 基地址（默认读取 `MINERU_API_BASE` 或 `https://mineru.net`）
- `mode`: `precision`（精准解析，需 `MINERU_API_TOKEN`）| `agent` | `auto`
- `page_ranges`: 可选页码范围（例如 `1-5,10`，上传前执行本地语法校验）
- `model_version`: `pipeline` | `vlm` | `MinerU-HTML`
