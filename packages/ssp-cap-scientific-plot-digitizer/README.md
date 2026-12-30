# 科研图表坐标轴标定与像素级曲线数据反演引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-scientific-plot-digitizer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`DATA_ETL_PARQUET_CSV_JSON`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

纯 JS 离线科研图表坐标轴仿射/对数标定与像素级曲线颜色反演引擎，支持 PNG/JPEG 栅格图提取 (x, y) 数值序列与安全 CSV 导出。

### 可用边界

适用于清晰色彩区分曲线的 PNG/JPEG 2D 笛卡尔科研图表（线性或 log10 坐标轴）；不支持 WebP、矢量 PDF/SVG 或多曲线严重重叠图像。

### 已知局限

- 单张栅格图强制限制不超过 1600 万像素（64 MiB RGBA），以防止解压缩炸弹耗尽内存。
- JPEG 有损压缩会引入边缘色差，建议适当调大颜色容差并核验提取点数。

### 上游缺陷修复与安全加固

1. 在 PNG/JPEG 解码前解析 IHDR 尺寸并强制实施 16M 像素 / 64 MiB 内存上限，阻断 PNG/JPEG 解压炸弹 OOM。
2. 修复 drawDisc 缺少画布坐标越界检查导致的 RGBA 缓冲区越界写入缺陷。
3. 在 csvCell 导出中增加非数值公式前缀（=、+、-、@、Tab、CR）中和，防止电子表格公式注入。

---

## 系统接口说明

### 暴露工具列表

- `calibrate_plot_axes`：Compute linear or log10 pixel-to-data affine/axis calibration transforms from user-supplied reference axis pixel points and numeric values.
- `digitize_plot_curve`：Extract numeric (x, y) data series from a calibrated PNG/JPEG scientific plot image inside --data by target curve color/tolerance, returning structured points, CSV text, and optional verification overlay PNG.

### 多租户隔离与安全契约

- 无状态图像处理服务，所有 PNG/JPEG 输入与可选 CSV/叠加图输出严格限制在 --data 沙箱内，强制阻断路径穿越与符号链接逃逸。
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
node bin/cli.mjs --tool calibrate_plot_axes --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
