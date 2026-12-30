# 外键保真脱敏仿真测试数据集生成引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-synthetic-data-twin`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`DATA_ETL_PARQUET_CSV_JSON`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖外键保真脱敏仿真测试数据集生成引擎，支持 CSV/TSV/JSONL/JSON 列类型与 PII 画像分析，并基于单租户独立 HMAC 密钥跨表保持外键引用一致性，同时脱敏邮箱、手机号、证件号、IP 与 API 密钥。

### 可用边界

适用于结构化 CSV、TSV、JSONL 与 JSON 数组表格数据的脱敏仿真与外键保真合成；不处理二进制 Parquet 或非结构化文档。

### 已知局限

- 仅支持 CSV、TSV、JSONL、JSON 文本格式输入输出。
- 租户专属 HMAC 密钥持久化于 --data/.twin_store/hmac.key，跨不同 --data 租户目录的伪匿名外键互相隔离。

### 上游缺陷修复与安全加固

1. 移除对外部认证与 HTTP 服务模块的静态导入，清理默认用户主目录存储路径，强制将 HMAC 密钥与台账隔离绑定至 --data/.twin_store。
2. 加固 serializeDelimited 对非数值公式前缀（=、+、-、@、Tab、CR）的 CSV 表格公式注入中和，并拦截畸形 JSONL 失败关闭。

---

## 系统接口说明

### 暴露工具列表

- `data_twin_profile`：Profile a CSV, TSV, JSONL, or JSON dataset to classify column data types, null rates, and PII/secret/relational-key columns without writing output.
- `data_twin_synthesize`：Generate a deterministic, format-preserving, referentially consistent synthetic twin dataset (preserving HMAC foreign keys across tables while redacting emails, phones, IDs, names, IPs, and API secrets).

### 多租户隔离与安全契约

- 带本地状态（--data/.twin_store）的多租户隔离服务，所有数据集输入、脱敏输出及 HMAC 密钥均严格限定于 --data 沙箱内，绝不读写用户主目录或外部路径。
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
node bin/cli.mjs --tool data_twin_profile --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
