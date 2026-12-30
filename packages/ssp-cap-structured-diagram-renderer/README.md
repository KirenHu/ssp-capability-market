# 结构化技术图表确定性渲染与可读性校验引擎

- **SSP 服务编号**：`ssp-cap-structured-diagram-renderer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22 + Python >= 3.9（100% Python 标准库、零第三方 PyPI 轮子、零浏览器/GUI，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **确定性技术图表渲染**：将结构化 IR JSON（`architecture` / `flow` / `layers` / `sequence` / `tree` / `timeline` / `quadrant` / `bar`）确定性渲染为自包含 HTML 与纯矢量 SVG，全字段自动 HTML/SVG 转义防 XSS。
2. **排版与可读性自动核验**：内置 `self_check` 与 `comprehension_check` 对重叠、溢出、图例完整性与阅读路径进行量化检查。
3. **多源图表逆向提取 IR**：纯离线解析 `.drawio`（含防 XXE 与防 deflate 炸弹保护）、`.excalidraw` 与 Mermaid `.mmd` 为统一节点/边/环路图谱 JSON。

### 适用边界与上游修复
- **适用边界**：纯无头容器仅输出 HTML 与矢量 SVG，已物理移除 Chromium 浏览器 PNG 截图逻辑。
- **上游修复**：重写 `export.py` 移除 `find_browser()` / `rasterize()` 浏览器路径，请求 `--png` 时显式返回 `E_HEADLESS_SVG_ONLY`；保留 `scripts/` 与 `assets/template.html` 自包含相对定位。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 全部输入输出路径通过租户沙箱严格限定在 `--data <tenant_dir>` 内，路径穿越与逃逸符号链接抛出 `E_SANDBOX_VIOLATION`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool render_structured_diagram --data /path/to/tenant_data \
  --input '{"spec_path":"arch.spec.json","out_html_path":"out/arch.html","out_svg_path":"out/arch.svg"}'
node bin/cli.mjs --tool extract_diagram_ir --data /path/to/tenant_data \
  --input '{"source_path":"diagram.mmd","format":"mermaid"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
