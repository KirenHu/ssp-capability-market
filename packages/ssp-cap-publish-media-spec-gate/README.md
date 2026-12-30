# 多平台对外发布素材几何规格零依赖质检闸门

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-publish-media-spec-gate`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`MARKETING_CONTENT_POSTER_DESIGN`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 Python 3 标准库多平台对外发布素材几何规格质检闸门，离线解析 PNG/JPEG/GIF/WebP 文件头校验分辨率、宽高比、体积、DPI、透明通道与多图一致性，内置主流内容平台规格库。

### 可用边界

适用于 PNG、JPEG、GIF、WebP 静态图片素材的发布前规格体检；TIFF 文件仅识别格式并给出人工复核提示。

### 已知局限

- TIFF 尺寸与 DPI 解析未实现，会返回 w=null、h=null 及人工核验提示。
- 不执行图像压缩或像素重采样，仅输出确定性合规判定与修法建议。

### 上游缺陷修复与安全加固

1. 修复 _jpeg_meta 在畸形 JPEG 标记 seglen < 2 时向回 seek 引发无限死循环的高危 DoS 漏洞，并增加 SOF0 读长校验。
2. 修复 _png_meta 无上限调用 f.read(length) 导致 20 字节畸形 PNG 声明 0xFFFFFFFF 块长触发 4 GiB OOM 漏洞，改为仅读取有界 IHDR/pHYs 字节并对截断 IHDR/pHYs/GIF 保护 struct.unpack。
3. 固定规格库路径为内置 references/platforms.json，所有素材文件路径严格限制在 --data 沙箱内。

---

## 系统接口说明

### 暴露工具列表

- `check_media_publish_spec`：Validate one or more images (PNG, JPEG, GIF, WebP, TIFF) inside --data against target Chinese/global publishing platform geometry specs (min/max dimensions, aspect ratio, file size, DPI, alpha channel, multi-image consistency) using zero-dep Python header parsers.
- `list_publish_platform_specs`：List or query supported publishing platforms and their exact image dimension, aspect ratio, format, and size specifications from the bundled platforms catalog.

### 多租户隔离与安全契约

- 无状态只读素材体检服务，规格库固定读取包内只读文件，所有待检媒体文件严格限定在 --data 沙箱目录内。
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
node bin/cli.mjs --tool check_media_publish_spec --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
