# 多方言 SQL AST 安全校验与高危操作防火墙引擎

- **SSP 服务编号**：`ssp-cap-sql-ast-security-firewall`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（纯离线内置 AST 解析器及 `big-integer` 依赖，零网络调用、零桌面 GUI，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（依赖清单及完整许可文本见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **反绕过 SQL AST 深度解析**：内置多方言 SQL AST 解析器，自动展开 MySQL 可执行注释（如 `/*!50000 DROP TABLE ... */`）、识别表别名与 CTE 作用域，精准还原真实目标表与字段名，拒绝仅靠正则分词被轻松绕过的伪防线。
2. **元数据探测与堆叠多语句防护**：完整覆盖 `DESCRIBE db.table`、`SHOW CREATE TABLE`、`SHOW TABLE STATUS LIKE '...'` 等结构探测语句，并支持开启只读拦截（`read_only`）与堆叠多语句阻断（`disallow_multi_statement`）。
3. **黑名单与严格跨库隔离白名单（Fail-Closed）**：支持 `blacklist` 与 `whitelist_emulate` 双模式；启用 `strict_qualified_grants: true`（默认开启）后，裸表名授权（如 `user`）绝不会跨库放行 `mysql.user`；任何畸形或无法解析的 SQL 默认按安全优先（fail-closed）直接拒绝。
4. **租户隔离脱敏审计日志**：可选将每次判定记录追加写入租户目录 `<dataDir>/sql-audit.jsonl`，默认自动脱敏 SQL 字符串字面量（如密钥、口令），绝不触碰宿主机环境变量或用户家目录。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境、依赖许可与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具定义
node bin/cli.mjs --list-tools

# 校验单条 SQL（黑名单 + 只读 + 禁止多语句）
node bin/cli.mjs --tool validate_sql_security --data /path/to/tenant_data \
  --input '{"sql":"SELECT u.id FROM prod.orders u","policy":{"security_mode":"blacklist","read_only":true,"forbidden_tables":["prod.users"]}}'

# 校验 --data 目录下的 .sql 文件或脚本目录
node bin/cli.mjs --tool validate_sql_security --data /path/to/tenant_data \
  --input '{"sql_path":"queries/report.sql","policy":{"security_mode":"whitelist_emulate","granted_tables":["analytics.orders"],"strict_qualified_grants":true}}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：本能力聚焦离线确定性 SQL AST 安全评估，不建立数据库连接、不执行真实 SQL，也不发起远程权限中台网络调用。
- **上游核心修复**：
  1. 补齐原版内置 `node-sql-parser` 隐式依赖 `big-integer@1.6.52`（Unlicense）的离线封装与路径绑定，解决离线只读容器直接崩溃的阻断缺陷。
  2. 重写审计日志模块，移除宿主环境变量与用户家目录落盘路径，全部收口至 `<dataDir>/sql-audit.jsonl`。
  3. 剥离远程策略网络拉取代码，新增多语句真实计数 `statementCount` 与严格跨库授权开关 `strict_qualified_grants`，并补齐沙箱文件入口与提示注入标记检测。
