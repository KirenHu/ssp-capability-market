# 表格数据集快照比对与零依赖统计切片工具

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-tabular-dataset-diff`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`DATA_ETL_PARQUET_CSV_JSON`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖表格数据集快照建模、字段统计画像、模式漂移/类型漂移/分布差异比对与标准化报告导出引擎，支持 CSV、TSV 与 JSONL，源数据严格只读且写盘采用内容寻址原子落盘。

### 可用边界

适用于本地 CSV、TSV、JSONL 数据集及已生成快照 JSON 的画像与比对；超过 50,000 行的大数据集自动切换确定性哈希采样并显式披露采样口径。

### 已知局限

- 仅解析 CSV、TSV、JSONL 及自身快照 JSON，不直接读取二进制 Excel/Parquet 文件。
- 超过 50,000 行时统计画像与对比基于确定性采样集并标注 sampled=true。

### 上游缺陷修复与安全加固

1. 替换快照格式标识（tabular-dataset/snapshot@1）、导出格式标识（tabular-dataset/export@1）与报错文案中的旧宿主标识残留。
2. 将所有输入数据集、快照文件与导出目录严格绑定至 --data 沙箱并阻断路径穿越与越界写盘。

---

## 系统接口说明

### 暴露工具列表

- `dataset_snapshot_profile`：Build a deterministic content-addressed snapshot and statistical column profile (types, null rates, cardinality, quantiles, samples) for a CSV or JSONL dataset.
- `dataset_diff_and_export`：Compare two CSV/JSONL datasets or snapshots to detect schema drift, row count deltas, type shifts, and distribution changes, or export a canonical diff report.

### 多租户隔离与安全契约

- 无状态只读优先服务，所有输入数据与可选输出目录/路径均严格限制在 --data 沙箱目录内，强制拦截相对路径穿越、越界绝对路径与符号链接逃逸。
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
node bin/cli.mjs --tool dataset_snapshot_profile --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
