# ComfyUI 生成图 PNG 元数据解析与 LoRA/工作流图谱还原工具

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-aigc-png-workflow-audit`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 Python 3 标准库 ComfyUI / AIGC PNG 元数据离线解析与 LoRA/基础模型清单审计工具，提取 tEXt/zTXt/iTXt 块中的正向/反向提示词、基础模型、LoRA 权重链、采样器/CFG/种子与工作流节点图。

### 可用边界

适用于携带 ComfyUI prompt/workflow 文本块的 PNG 生成图资产审计与 CSV 汇总；不含工作流块的普通 PNG 将明确标记于 missing_workflow_files。

### 已知局限

- zTXt / iTXt 压缩元数据块强制实施 16 MiB 解压上限，超出将返回 CHUNK_DECOMPRESSION_LIMIT 报错。
- 非 PNG 格式（如 WebP/JPEG）或经平台剥离元数据块的 PNG 无法还原工作流。

### 上游缺陷修复与安全加固

1. 修复 read_png_chunks 对 zTXt/iTXt 块直接无上限调用 zlib.decompress 的解压炸弹 OOM 缺陷，改为 16 MiB 有界 decompressobj 解压。
2. 修复截断 IHDR（<8 字节）触发 struct.error 崩溃的缺陷。
3. 加固 --json/--csv 输出路径与目录遍历严格限制在 --data 沙箱内（阻断逃逸符号链接），并在 to_csv_row 中中和电子表格公式注入前缀。

---

## 系统接口说明

### 暴露工具列表

- `inspect_comfy_png_workflow`：Parse PNG tEXt/zTXt/iTXt chunks from one or more ComfyUI / A1111 AIGC PNG files inside --data to extract positive/negative prompts, checkpoint models, LoRA weights, sampler/CFG/seed parameters, and workflow node graph.
- `audit_aigc_lora_inventory`：Batch-scan a directory of AIGC PNG assets inside --data and aggregate unique base checkpoints, LoRA models/strengths, and missing-metadata compliance warnings.

### 多租户隔离与安全契约

- 无状态 PNG 元数据审计服务，所有输入 PNG 路径、扫描目录与可选 CSV 输出严格限定于 --data 沙箱并阻断外部符号链接。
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
node bin/cli.mjs --tool inspect_comfy_png_workflow --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
