# 音视频容器与编码头无依赖解析引擎

- **SSP 服务编号**：`ssp-cap-media-container-binary-inspector`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部依赖、无需 ffmpeg/ffprobe、纯离线只读运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **真实魔数嗅探与防伪装检测**：完全忽略文件扩展名，基于二进制魔数与帧同步链准确识别 MP4/MOV、MKV/WebM、RIFF（WAV/AVI）、FLAC、Ogg、ASF、MP3、AAC ADTS、AC-3、MPEG-TS、MPEG 基本流及 M3U8 播放列表，自动标记扩展名与真实容器不一致（`extension_mismatch`）。
2. **多容器深度元数据解析**：无需外部原生二进制，直接读取时长、音视频编码、分辨率、采样率、声道、位深、码率与标签信息。
3. **只读离线安全**：仅读取头尾受控切片，绝不写入文件，M3U8 内引用的远程 HTTP/HTTPS 地址仅作引用上报绝不发起网络请求。

### 适用边界与上游修复
- **适用边界**：面向本地只读音视频容器头识别；不执行解码转码。
- **上游修复**：抽离纯二进制解析分发核心消除宿主依赖；加固 MP4 `ftyp` 与畸形 64-bit box 边界防护防止越界异常；对 0 字节文件提供结构化诊断并增加媒体标签与 M3U8 文本的提示注入检测。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 所有 `media_path` 参数通过租户沙箱严格限制在 `--data <tenant_dir>` 内，路径穿越与逃逸符号链接一律抛出 `E_SANDBOX_VIOLATION`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool inspect_media_container --data /path/to/tenant_data \
  --input '{"media_path":"sample.mp4"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
