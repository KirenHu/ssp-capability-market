# KiCad 原理图（.kicad_sch）解析、ERC 校验、SVG 渲染与 BOM 导出引擎

- **SSP 服务编号**：`ssp-cap-kicad-schematic-bom`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`DIAGRAM_MERMAID_CAD_RENDER` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

纯离线 KiCad 原理图（.kicad_sch 及旧版 .sch）单页与多页层级解析、ERC/总线网络提取、KiCad E-格式网表导出、分组 BOM CSV 生成及纯 JS 矢量 SVG 渲染引擎（零 KiCad 桌面程序或浏览器依赖）。

### 核心能力亮点

1. 原理图与网表解析（`kicad_parse_and_netlist`）：支持单页与多页层级总线/标签合并，导出标准 KiCad E-格式网表。
2. 分组 BOM 导出（`kicad_export_bom_csv`）：自动过滤电源符号并尊重 DNP 标记，输出标准 CSV。
3. 离线矢量渲染（`kicad_render_svg`）：纯 JS 生成可检查的原理图 SVG 矢量图。

### 适用边界与已知局限

- **适用边界**：适用于 KiCad 6/7/8/9 .kicad_sch 与传统 EESchema .sch 原理图解析与网表/BOM/SVG 导出；已移除依赖外部 Perl 的 Altium 转换器以保证纯离线 Node 运行。
- 不支持直接转换 Altium .SchDoc（需上游转为 KiCad 原理图后再解析）。
- S-表达式解析强制 256 层最大嵌套深度与引号闭合校验，防畸形输入 DoS。

### 上游修复与安全加固

1. 移除上游宿主入口、外部 Perl Altium 脚本与 Python 辅助测试，实现 100% 零依赖 Node 离线运行。
2. 修复 lib/export.js 默认网表工具标识为 kicad-schematic-bom，消除导出 .net 中的宿主标识残留。
3. 修复 lib/sexpr.js 对文件尾未闭合双引号静默截断的缺陷并增加 256 层嵌套上限。
4. 加固 lib/hierarchy.js::loadDesign 子页 Sheetfile 路径解析，强制约束在 --data 沙箱内，阻断 ../../etc/passwd 越界读取。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态原理图解析服务，主原理图、所有层级子页 Sheetfile 及可选 .net/.csv/.svg 输出均严格限定在 --data 沙箱内。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `kicad_parse_and_netlist` | Parse modern KiCad (.kicad_sch) or legacy (.sch) single-sheet or multi-sheet hierarchical schematics into structured components, nets, buses, and KiCad E-format netlists. |
| `kicad_export_bom_csv` | Generate a grouped Bill of Materials (BOM) CSV (excluding power symbols and honoring DNP flags) from a parsed KiCad schematic or hierarchical design. |
| `kicad_render_svg` | Render a KiCad schematic sheet to deterministic vector SVG markup (offline pure JS, zero headless browser or KiCad GUI binary required). |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool kicad_parse_and_netlist --data /path/to/tenant_data --input '{"schematic_path":"board/root.kicad_sch","hierarchical":true}'
node bin/cli.mjs --tool kicad_export_bom_csv --data /path/to/tenant_data --input '{"schematic_path":"board/root.kicad_sch","out_csv_path":"out/bom.csv"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
