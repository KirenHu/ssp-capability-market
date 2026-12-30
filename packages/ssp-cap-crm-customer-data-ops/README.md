# 多源企业 CRM 客户清洗合并与 RFM 分层引擎

- **SSP 服务编号**：`ssp-cap-crm-customer-data-ops`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（基于 Node 22 内置 `node:sqlite` 与内联 SheetJS Community Edition，零外部安装依赖、纯离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **多源数据导入与脏数据体检**：支持 CSV/XLSX 导入，自动推断手机号、日期、金额、身份证、车架号等字段类型，精准揪出 Excel 科学计数法截断手机号（如 `1.38001E+10`）、全角数字、货币前缀与空列。
2. **确定性实体合并与对账门禁**：通过强弱身份规则将多表客户归并入版本化 SQLite 数据库，诚实暴露重复客户与孤儿未关联交易比例（`LINK_RATE_MIN` 对账告警），绝不静默丢行。
3. **闭合词表防注入分析**：内置 `segments`、`metric`、`breakdown`、`compare`、`cohort`、`quality` 等闭合分析词表查询，彻底阻断任意 SQL 注入并保护客户隐私字段。

### 适用边界与上游修复
- **适用边界**：面向本地 CSV/XLSX 文件的纯离线运营分析；远程多维表在线拉取已物理禁用。
- **上游修复**：剥离外部多维表同步模块并替换为 fail-closed `E_OFFLINE_ONLY` 离线桩；正式登记内嵌 SheetJS Apache-2.0 许可证声明；加固 `dataset_name` 路径穿越拦截并静音 `node:sqlite` 实验警告。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 所有数据集目录、SQLite 数据库与查询日志均隔离在 `--data <tenant_dir>` 沙箱内；非法 `dataset_name` 或越界 `input_paths` 统一返回 `E_SANDBOX_VIOLATION`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool crm_ingest_and_profile --data /path/to/tenant_data \
  --input '{"dataset_name":"edu_demo","preset":"education","input_paths":["customers.csv","txns.csv"]}'
node bin/cli.mjs --tool crm_build_version_and_query --data /path/to/tenant_data \
  --input '{"dataset_name":"edu_demo","as_of":"2026-03-31","query":{"kind":"segments","params":{}}}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
