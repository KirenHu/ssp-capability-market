# 临床医疗数据脱敏标准化与质量治理流水线

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-clinical-data-pipeline`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

临床医疗数据离线脱敏标准化与质量治理 8 阶段流水线（采集 -> 画像 -> 中英文同义字段映射 -> 清洗 -> ICD-10/科室标准化 -> 五维质量评分与隔离 -> HMAC-SHA256 伪匿名与 PHI 脱敏 -> SQLite/CSV 落盘），内置纯 Python openpyxl 离线轮子。

### 可用边界

适用于临床 CSV、TSV 与 Excel .xlsx 表格数据的离线清洗治理与隐私脱敏；调用真实流水线时必须通过 MEDPIPE_SALT 环境变量或显式 salt 参数注入 >= 16 字节租户密钥盐。

### 已知局限

- 强制实施 Fail-Closed 密钥策略：未注入 MEDPIPE_SALT 或长度小于 16 字节时立即拒绝执行，绝不自动生成明文盐文件。
- XLSX 解析上限 50 MiB 文件大小与 100,000 行，防止超大 XML 压缩炸弹耗尽内存。

### 上游缺陷修复与安全加固

1. 剥离 FastAPI/uvicorn/pydantic HTTP 服务端层，裁剪 14 个重型依赖，仅保留纯 Python openpyxl@3.1.5 + et-xmlfile@2.0.0 离线双架构兼容轮子。
2. 修复 _salt() 在未配置 MEDPIPE_SALT 时静默生成明文 .pseudonym_salt 文件的严重安全漏洞，改为严格 Fail-Closed 强制要求 >= 16 字节租户密钥。
3. 修复 OUTPUT_DIR 默认指向源码上级目录及后台守护线程每阶段休眠 600ms 导致的异步竞态，改为同步确定性落盘至 --data/medical_governed.db。
4. 加固 _read_xlsx 文件/行数上限与 _write_csv 表格公式注入（=、+、-、@）中和保护。

---

## 系统接口说明

### 暴露工具列表

- `run_clinical_data_pipeline`：Execute the 8-stage clinical ETL governance pipeline (ingest -> profile -> Chinese/English synonym mapping -> cleaning -> ICD-10/department standardization -> 5-dimension quality scoring & quarantine -> HMAC-SHA256 pseudonymization & PHI masking -> SQLite & CSV load) synchronously inside --data.
- `query_governed_clinical_store`：Inspect persisted job history, quality report summaries, and row counts from the tenant-isolated `--data/medical_governed.db` SQLite store.

### 多租户隔离与安全契约

- 带本地 SQLite 状态库（--data/medical_governed.db）的多租户临床治理服务，强制绑定 MEDPIPE_OUTPUT_DIR=--data、输入文件沙箱校验与 Fail-Closed 租户盐隔离。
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
node bin/cli.mjs --tool run_clinical_data_pipeline --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
