# 离线邮件归档 MIME 解析与线索重组引擎

- **SSP 服务编号**：`ssp-cap-email-archive-mime-forensics`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

纯离线邮件归档（.eml 目录与 .mbox）RFC 2822/MIME 深度解析、RFC 2047 多字符集（GBK/UTF-8/QP/Base64）解码、线索聚合、四栏行动分诊（含中英文截止日提取）与防公式注入 UTF-8 BOM CSV/Markdown/JSON 导出引擎。

### 核心能力亮点

1. MIME 离线解析与线索重组（`mailbox_scan_and_threads`）：解码 GBK/UTF-8 RFC 2047 主题与 Quoted-Printable/Base64 正文，剥离 `<script>`，提取附件元信息并按线索归并。
2. 行动分诊与安全导出（`mailbox_triage_and_export`）：自动抽取中英文截止日期与四栏优先级，支持 UTF-8 BOM CSV（内置公式注入中和）、Markdown 与 JSON 输出。

### 适用边界与已知局限

- **适用边界**：适用于已导出的离线 .eml/.mbox 邮件归档取证与待办分诊；不连接 IMAP/SMTP 服务器，不加载远程 HTML 跟踪像素。
- 不解密 S/MIME 或 PGP 加密邮件，不解析微软专有 TNEF（winmail.dat）附件。
- 单邮件文件上限 200MB，超出自动跳过并记入 skipped 列表。

### 上游修复与安全加固

1. 移除上游宿主适配插件与内置 CLI，清理 lib/mime.mjs 与 lib/export.mjs 中的宿主注释标识。
2. 增强 lib/archive.mjs::findMailFiles，支持直接传入单个 .eml/.mbox 文件路径，并在目录遍历中拦截越界符号链接。
3. 集成非信任邮件主题与正文提示注入检测（prompt_injection_flags），确保导出文件严格落在 --data 沙箱内。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线解析引擎，所有邮件归档输入与可选导出文件路径均严格受控于 --data 沙箱，对邮件主题与正文自动执行提示注入扫描。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `mailbox_scan_and_threads` | Scan an offline .eml directory or .mbox archive, parse RFC 2822/MIME headers, RFC 2047 encoded words, multipart bodies, and attachment metadata, and reconstruct deduplicated email threads. |
| `mailbox_triage_and_export` | Classify offline email threads into 4 action buckets with Chinese/English deadline extraction and export structured JSON, Markdown brief, or Excel-safe BOM CSV. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool mailbox_scan_and_threads --data /path/to/tenant_data --input '{"archive_path":"mail_export"}'
node bin/cli.mjs --tool mailbox_triage_and_export --data /path/to/tenant_data --input '{"archive_path":"mail_export","format":"csv","include_all":true,"out_path":"out/todos.csv"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
