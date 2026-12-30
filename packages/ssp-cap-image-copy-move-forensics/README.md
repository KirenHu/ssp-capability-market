# 图像复制粘贴与镜像篡改取证引擎

- **SSP 服务编号**：`ssp-cap-image-copy-move-forensics`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

纯离线图像复制粘贴（Copy-Move）与水平/垂直镜像篡改取证引擎：内置零依赖纯 JS PNG 解码器、像素与解压炸弹硬上限、感知块哈希与归一化互相关（NCC）区域比对及标准 SARIF 2.1.0 报告生成。

### 核心能力亮点

1. 复制粘贴与镜像篡改检测（`detect_image_copy_move`）：离线解码 PNG，自动过滤低纹理纯色背景并输出候选克隆区域、NCC/Hamming 指标及可选 SARIF 2.1.0 报告。
2. PNG 结构与安全元数据巡检（`inspect_png_integrity_metadata`）：零像素分配快速校验 PNG 魔数、IHDR 尺寸与资产门禁。

### 适用边界与已知局限

- **适用边界**：适用于 8-bit 灰度/RGB/RGBA 非交错 PNG 图像（<= 1600 万像素）的离线复制粘贴与镜像篡改取证；JPEG/WebP 需先由上游转为 PNG。
- 纯 JS 离线解码器仅原生支持 8-bit 非交错 PNG（colorType 0/2/6），不支持直接解码 JPEG/WebP。
- 单图最大像素上限 16,000,000（64 MiB RGBA），超限立即熔断以防解压炸弹 OOM。

### 上游修复与安全加固

1. 剥离依赖外部宿主存储与配置的 runtime/config/tools 模块，实现 100% 零依赖无状态取证引擎。
2. 清理 lib/report.js SARIF driver 名称与全部模块注释中的宿主标识，统一输出 image-copy-move-forensics。
3. 强化 lib/png.js 解压上限与超大尺寸熔断，强制 16M 像素与 inflateSync maxOutputLength 防护并统一抛出 IMAGE_DIMENSION_OR_SIZE_LIMIT_EXCEEDED。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线图像取证服务，所有 image_path 严格限定在 --data 沙箱内并校验文件体积与像素上限，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `detect_image_copy_move` | Decode a PNG image from --data (or base64) and run deterministic block-hash / DCT-style copy-move and horizontal/vertical mirror tampering forensics, returning candidate regions, similarity metrics, and optional SARIF report. |
| `inspect_png_integrity_metadata` | Validate PNG chunk structure, dimensions, bit depth, color type, and asset-guard thresholds on a PNG inside --data. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool detect_image_copy_move --data /path/to/tenant_data --input '{"image_path":"figure1.png","include_sarif":true}'
node bin/cli.mjs --tool inspect_png_integrity_metadata --data /path/to/tenant_data --input '{"image_path":"figure1.png"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
