# 多关系型数据库只读元数据探查与受控 SQL 查询服务

- **SSP 服务编号**：`ssp-cap-multi-rdbms-explorer`
- **能力池 / 优先级**：B 池（支持本地 SQLite 与外部数据库只读接入）/ P0
- **运行环境**：Node.js >= 22（内置 `node:sqlite` 零外部强制依赖、零桌面 GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器实测验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **只读元数据探查与统计剖析**：支持表清单概览（`overview`）、列/主键/外键 Schema（`schema`）、空值率/基数/Top 值统计（`profile`）及跨表关系推断（`relationships`）。
2. **只读 SQL 防火墙**：`assertReadOnlySql()` 在执行前硬性阻断 `DROP`、`DELETE`、`INSERT`、`UPDATE`、`ALTER`、`PRAGMA`、`ATTACH` 及多语句堆叠注入（`; DROP TABLE`），并通过 `applyRowLimit()`（别名 `ssp_query`）限制最大返回行数。
3. **合规驱动裁剪与凭据脱敏**：按开源许可红线永久移除 `oracle` 与 `postgres` 驱动；异常经 `sanitizeError()` 自动擦除连接密码与凭据串，SQLite 路径严格限制在 `--data` 沙箱目录内。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 探查沙箱内 SQLite 库表与执行只读查询
node bin/cli.mjs --tool rdbms_schema_and_readonly_query --data /path/to/tenant_data \
  --input '{"driver":"sqlite","sqlite_path":"erp.sqlite","action":"overview"}'
node bin/cli.mjs --tool rdbms_schema_and_readonly_query --data /path/to/tenant_data \
  --input '{"driver":"sqlite","sqlite_path":"erp.sqlite","action":"query","sql":"SELECT id, name FROM orders","limit":50}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试使用沙箱内真实 Node 22 `node:sqlite` 数据库完成全流程探查、只读拦截、脱敏与合规驱动阻断验证。
- **上游核心修复**：永久删除 `oracle.js` 与 `postgres.js`；将所有子查询别名重命名为 `ssp_query`/`ssp_src`；移除宿主安装命令提示并强化 `--data` SQLite 沙箱与符号链接拦截。
