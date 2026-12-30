# 无浏览器原生HTML/CSS图像渲染引擎

- **SSP 服务编号**：`ssp-cap-headless-html-rasterizer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL` / `STATELESS`
- **运行环境**：Node.js >= 22（已完整离线内置 Linux 双架构 npm 运行时依赖、零桌面 GUI/Office，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

无浏览器原生 HTML/CSS 离线图像渲染引擎：基于便携式 Rust/WASM Takumi 排版光栅化内核（零 Chromium/Playwright/GUI），将静态 HTML/CSS 卡片确定性渲染为 PNG / JPEG / WebP 图像，绝不执行脚本、绝不发起网络请求。

### 核心能力亮点

1. 无浏览器离线渲染（`html_rasterize_image`）：通过内嵌 WASM Takumi 引擎在 Linux x86_64 与 aarch64 上确定性输出 PNG / JPEG / WebP。
2. 严密内存与沙箱防护：前置校验画布像素上限（4096x4096）、格式白名单及字体/输出路径沙箱隔离。

### 适用边界与已知局限

- **适用边界**：适用于静态 HTML/CSS 卡片、报表摘要图与 OpenGraph 图像离线光栅化（最大输出 4096x4096，缩放 0.5x..4x）；CJK 汉字渲染需传入沙箱内开源字体文件或系统 /usr/share/fonts 字体。
- 仅渲染静态 HTML/CSS 布局子集，故意忽略且绝不执行任何 <script> 脚本或外部远程图片/字体请求。
- 最小化 Linux 容器默认不含 CJK 字体，如需渲染中文字符请通过 font_files 参数传入沙箱内 TTF/OTF/WOFF2 字体。

### 上游修复与安全加固

1. 剥离上游宿主入口与含宿主标识的自测脚本，采用便携式 @takumi-rs/wasm 离线后端实现 Linux x86_64 与 aarch64 零平台二进制全兼容。
2. 修复 lib/render.js 缺少画布尺寸上限与格式校验的缺陷，强制限制 width*scale <= 4096、height*scale <= 4096、scale 范围 [0.5, 4] 及 format 白名单（png/jpeg/webp），彻底防超大尺寸 OOM。
3. 修复 lib/fonts.js 环境变量命名（改用 SSP_HTML_RASTER_FONTS）并强制对调用方传入的 font_files 执行 --data 沙箱校验，阻断任意宿主机文件读取。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线光栅化引擎，所有 html_path、font_files 与 out_path 严格限定在 --data 沙箱内（仅系统回退只读检查 /usr/share/fonts），零脚本执行与零外网请求。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `html_rasterize_image` | Render static HTML/CSS markup offline (no Chromium/Playwright/GUI) via Rust/WASM Takumi layout engine to PNG, JPEG, or WebP file inside --data or base64 payload. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool html_rasterize_image --data /path/to/tenant_data --input '{"html":"<div style=\"display:flex;width:400px;height:200px;background:#1e293b;color:#fff\">Card</div>","width":400,"height":200,"format":"png","out_path":"out/card.png"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
