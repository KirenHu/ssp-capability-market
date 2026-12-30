# 多字符集文件无损检测与编辑引擎

- **SSP 服务编号**：`ssp-cap-legacy-cjk-encoding-guardian`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（全离线内置 `iconv-lite` / `chardet` 依赖，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **高精度多字符集与 BOM/换行检测**：离线识别 GB18030、GBK、Big5、Shift_JIS、EUC-KR、UTF-8/BOM、UTF-16LE/BE，输出候选置信度评分、BOM 标记及 CRLF/LF/CR 换行风格。
2. **无损保码原子编辑**：按文件原编码、原 BOM 字节与原换行符执行精确替换并原子重命名落盘，杜绝 UTF-8 污染或 CRLF 破坏。
3. **不可映射字符硬阻断（Fail-Closed）**：写回前强制执行双向回环校验，若编辑内容包含目标编码无法表示的字符（如向 GBK 文件写入 Emoji），立即拒绝写入并保持原文件字节零变更。

### 适用边界与上游修复
- **适用边界**：面向文本类存量业务文件；自动拒识含 NUL 字节的二进制文件及与 BOM 冲突的强制编码覆盖。
- **上游修复**：剥离原版全部宿主依赖；修复 `lib/encoding-state.js` 对已移除提示词模块的静态导入并内联 SSP 原生建议提示；绑定包内离线 `vendor/node_modules` 依赖解析。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 全部文件路径与原子临时文件严格限定在 `--data <tenant_dir>` 沙箱内，路径穿越与逃逸符号链接统一抛出 `E_SANDBOX_VIOLATION`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool detect_and_read_encoded_file --data /path/to/tenant_data \
  --input '{"file_path":"legacy_gb18030.csv"}'
node bin/cli.mjs --tool edit_file_preserving_encoding --data /path/to/tenant_data \
  --input '{"file_path":"legacy_gb18030.csv","target":"100.00","replacement":"200.00"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
