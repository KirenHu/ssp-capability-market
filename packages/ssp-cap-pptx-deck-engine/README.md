# PPT 演示文稿生成与企业母版品牌合规引擎

- **SSP 服务编号**：`ssp-cap-pptx-deck-engine`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（纯 JS 离线内嵌 `@office-kit/pptx`、`csv-parse`、`jsep`、`latex-utensils`，零 LibreOffice/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **结构化 DeckSpec 编译**：从结构化 JSON 规格一键编译原生 OOXML `.pptx`、单文件交互式 `.html` 放映稿以及 Markdown 演讲讲义，支持 24 套大师视觉主题、6 套母版骨架、原生图表、架构图、Mermaid、LaTeX 公式、代码展示页与受控表达式数据绑定。
2. **PPTX 内容提取与企业母版吸收**：离线解析已有 `.pptx` 文件，提取每页标题/要点/表格/图表与备注，或吸收企业母版主题色板、字体、Logo 与视觉规范为企业品牌宪章（Brand Kit）。
3. **多工程无损拼装与品牌合规审计**：支持跨多份工程文件无损合并演示文稿并自动重映射证据引用，支持校验企业品牌禁用词与主色漂移合规项。
4. **安全与 XML 确定性校验**：HTML/OOXML 全链路转义防 XSS，数据绑定采用受控 AST 白名单阻止原型链攻击，生成后自动验证 OOXML ZIP 结构合法性。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 所有工程配置、品牌宪章（`<dataDir>/.ssp-ppt/`）、参考 `.pptx`、图片/CSV 数据源及输出文件严格限定在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节及逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。
- 提取外部 `.pptx` 文本时自动执行提示注入扫描，命中项记入 `prompt_injection_flags`。

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 编译结构化 DeckSpec 为 .pptx 与 .html
node bin/cli.mjs --tool build_presentation_deck --data /path/to/tenant_data \
  --input '{"spec":{"title":"Q2 战略复盘","theme":"consulting","slides":[{"layout":"cover","title":"Q2 战略复盘","subtitle":"核心经营指标与增长路线"},{"layout":"bullets","title":"核心增长引擎","bullets":["海外收入同比增长 42%","企业级续费率达到 118%"]}]},"out_dir":"out","formats":["pptx","html","handout_md"]}'

# 提取已有 .pptx 内容或吸收品牌规范
node bin/cli.mjs --tool absorb_or_extract_pptx --data /path/to/tenant_data \
  --input '{"action":"extract","pptx_path":"out/deck.pptx"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **已知边界**：
  - 无头离线引擎已剥离 LibreOffice 光栅渲染模块，不支持将幻灯片转为 PNG 截图预览（调用对应接口将明确返回 `unavailable` 状态）。
  - 图片资产与数据绑定源文件必须位于租户 `--data` 目录内，不支持外链图片与符号链接。
- **上游核心修复**：
  1. 移除 `deck-advanced.mjs` 中对 `deck-render.mjs`（LibreOffice 桥接）的静态导出与动态导入，替换为显式无头 `unavailable` 响应，并完整剥离 `lib/` 桌面回收站/工作台模块。
  2. 彻底清理全部 41 个核心脚本中的旧宿主目录、CSS 类前缀、OOXML 主题名及占位域名，统一替换为 `.ssp-ppt` / `.ssp-*` / `app.ssp-deck.local`，确保源码与生成产物零宿主残留。
  3. 离线内嵌 4 个运行期 npm 依赖（连同传递依赖共 8 个经核验宽松许可组件），并将全部读写路径、图片加载与品味配方存储强制收口至租户 `--data` 沙箱。
