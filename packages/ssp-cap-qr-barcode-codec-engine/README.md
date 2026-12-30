# 二维码与工业条码编解码引擎

- **SSP 服务编号**：`ssp-cap-qr-barcode-codec-engine`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（全离线内置 `qrcode` / `pngjs` / `jpeg-js` / `jsqr` / `@zxing/library` 纯 JS 依赖，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **双引擎离线扫码解码**：按图像真实魔数识别 PNG/JPEG，优先使用 `jsQR` 快速解码二维码，未命中时自动回退 `@zxing/library` `MultiFormatReader` 识别工业 1D/2D 条码（Code128/EAN/UPC/DataMatrix 等）。
2. **高容错中文/UTF-8 二维码生成**：支持自定义尺寸（128–2048px）与 `L/M/Q/H` 四级纠错码生成确定性 PNG 图像。

### 适用边界与上游修复
- **适用边界**：仅处理租户沙箱内本地 PNG/JPEG 图像；不支持 WebP 与远程 URL。
- **上游修复**：彻底删除 `lib/decode.js` 中的远程 `fetch()` SSRF 向量并抛出 `E_OFFLINE_ONLY`；替换默认输出目录外部前缀为 `qr-out` 并封堵 `out_path` 目录穿越漏洞；将 JPEG 解压内存上限从 512MB 收紧至 64MB；新增扫码结果非信任文本提示注入检测。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 全部输入输出路径通过租户沙箱严格限定在 `--data <tenant_dir>` 内，路径穿越、逃逸符号链接抛出 `E_SANDBOX_VIOLATION`，远程 URL 抛出 `E_OFFLINE_ONLY`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool generate_qr_code --data /path/to/tenant_data \
  --input '{"text":"INV-2026-001","size":256,"error_correction":"M","out_path":"qr-out/inv.png"}'
node bin/cli.mjs --tool decode_qr_barcode --data /path/to/tenant_data \
  --input '{"image_path":"qr-out/inv.png"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
