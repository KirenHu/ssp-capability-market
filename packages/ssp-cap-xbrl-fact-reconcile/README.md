# XBRL 财务事实勾稽与重述差异比对引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-xbrl-fact-reconcile`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`FINANCE_ACCOUNTING_AUDIT`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖 XBRL 财务事实勾稽与重述差异比对引擎，支持 US-GAAP、IFRS 与中国 CAS 中英文财务科目别名，离线校验资产负债表与利润表恒等式、重述变动及跨币种单位冲突告警。

### 可用边界

适用于规范化 XBRL JSON 事实快照（内联或 --data 沙箱 JSON 文件）；不直接解析原始 iXBRL HTML/ZIP 申报压缩包。

### 已知局限

- 输入为结构化 XBRL JSON 事实数组或文档对象，原始 iXBRL HTML/ZIP 需由上游先提取为 JSON 事实快照。
- 当同一恒等式或同一重述科目出现跨币种/跨计量单位混用时，将显式输出 unitWarnings[] 告警提示。

### 上游缺陷修复与安全加固

1. 补充恒等式校验与重述比对的显式计量单位/币种一致性检查（unitWarnings[]），防止 USD 与 CNY 混用时静默通过勾稽或漏报单位变更。
2. 剥离旧命令行入口并清除核心模块注释中的外部宿主命名残留，所有文件读取绑定 --data 沙箱。

---

## 系统接口说明

### 暴露工具列表

- `xbrl_check_identities`：Validate core XBRL accounting identities (`Assets = Liabilities + Equity` and `Revenue - Expenses = Net Income`) across US-GAAP/IFRS/CAS Chinese-English concept aliases with configurable absolute tolerance and unit-mismatch warnings.
- `xbrl_diff_restatement`：Compare two XBRL financial fact snapshots (prior vs restated filing) by normalized concept name to report added, removed, and numerically changed facts with exact delta, percentage change, and unit-change warnings.

### 多租户隔离与安全契约

- 无状态计算服务，所有 JSON 事实文件均严格从 --data 沙箱只读加载，零磁盘写入，强制拦截路径穿越与符号链接逃逸。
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
node bin/cli.mjs --tool xbrl_check_identities --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
