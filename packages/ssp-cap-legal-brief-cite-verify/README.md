# 法律与专利文书断言—原文逐字引文核验引擎

- **SSP 服务编号**：`ssp-cap-legal-brief-cite-verify`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **4 类机械引文合规核验**：离线核验法律答辩状/专利意见陈述书中的无引文事实断言、逐字引文对不上原文（自动忽略空白与全半角标点差异）、引文长度低于阈值（默认 8 字）及悬空段落号（`[0001]` / `【0001】`）。
- **零依赖原生 `.docx` 解析**：无需桌面 Word/WPS，直接解析 OOXML `word/document.xml`（含数值型 XML 实体解码）并内置 20MB 解压防炸弹保护。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool verify_legal_citations --data /path/to/tenant_data \
  --input '{"brief_path":"brief.docx","spec_path":"spec.docx","min_quote_chars":8}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`verify_legal_citations`。

## 已知边界与上游修复说明

- 仅作机械逐字对照与段落锚点校验，不对法律结论或技术创造性作实体判断。
- 已修复原版 `.docx` 解压缺少 `maxOutputLength` 防炸弹与越界检查的安全隐患、补齐数值型 XML 实体解码，并修复原版 CLI 未调用 `读docx` 的问题。
