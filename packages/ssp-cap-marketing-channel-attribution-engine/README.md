# 营销投放多触点归因与渠道报表引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-marketing-channel-attribution-engine`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`MARKETING_CONTENT_POSTER_DESIGN`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖营销投放多触点归因与渠道报表引擎，离线规范化触点与转化事件（含容错 UTM 解析），支持首次触点、末次触点、线性、时间衰减与位置加权五种守恒归因模型及跨模型渠道份额差异对比。

### 可用边界

适用于本地 JSON/NDJSON/CSV 触点与转化事件日志的离线归因与对比分析；完全不联网、不埋点、不依赖第三方统计 SDK。

### 已知局限

- 不执行跨设备身份图谱合并，严格按用户/点击标识与时间窗口匹配归因。
- 样本转化数不足时仅输出描述性渠道汇总，不作统计显著性推断。

### 上游缺陷修复与安全加固

1. 修复 lib/time.mjs 委托 Date.parse 导致 2026-02-31 等非法日历日期静默滚动为 2026-03-03 的日期错位缺陷，增加年月日回环校验严格拒绝非法日期。
2. 扩展支持线性、时间衰减（可配 half_life_days）与位置加权（40/20/40）三类多触点守恒归因模型及异常百分号编码 UTM URL 容错解析。
3. 清除 lib/report.mjs 与 lib/format.mjs 全部报告标题、工具名和注释中的外部宿主标识残留。

---

## 系统接口说明

### 暴露工具列表

- `attribute_marketing_channels`：Normalize touchpoint/conversion events (with UTM parsing) and run multi-touch marketing attribution (first_touch, last_touch, linear, time_decay, position_based) with revenue/conversion rollup and formatted Markdown/CSV/JSON report.
- `compare_attribution_models`：Compare two or more attribution models side-by-side on the same marketing touchpoint dataset and compute channel credit shifts and deltas.

### 多租户隔离与安全契约

- 无状态只读分析服务，所有可选事件文件路径均严格限定于 --data 沙箱内，零磁盘写入。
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
node bin/cli.mjs --tool attribute_marketing_channels --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
