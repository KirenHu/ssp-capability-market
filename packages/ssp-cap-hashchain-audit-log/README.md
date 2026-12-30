# SHA-256 防篡改哈希链审计日志与 SIEM 导出引擎

- **SSP 服务编号**：`ssp-cap-hashchain-audit-log`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`SECURITY_SAST_SBOM_CRYPTO` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

SHA-256 防篡改哈希链审计日志与多格式 SIEM（CEF / LEEF / OCSF / NDJSON）导出引擎：采用原子文件锁与 prev-hash 链式签名持久化写入租户隔离账本，支持逐行防篡改校验（精准定位被修改、删除或截断的序号）及防 CRLF/管道符日志伪造转义导出。

### 核心能力亮点

1. 原子链式写入（`append_audit_event`）：自动敏感字段脱敏、计算规范化 JSON 的 SHA-256 并链接上一条哈希。
2. 全链防篡改验证（`verify_audit_hashchain`）：精确识别任意单字节篡改、序号跳变、断链与崩溃截断行。
3. 多格式 SIEM 安全导出（`export_audit_siem`）：支持 CEF、LEEF、OCSF、NDJSON，并严格转义控制字符防日志注入。

### 适用边界与已知局限

- **适用边界**：适用于单机及容器化服务的离线合规审计落盘、完整性核验与 SIEM 对接导出；账本默认落盘于 --data/audit-log。
- 采用本地文件锁保障单机多进程顺序写入，不包含跨节点分布式共识协议。

### 上游修复与安全加固

1. 重写 lib/audit.mjs::defaultHome()，彻底移除原上游环境变量与默认家目录回退，未指定 --data / SSP_DATA_DIR 时快速失败。
2. 替换锁超时报错与 OCSF 导出字段 audit.schema 为宿主中立标识 hashchain-audit-log/v1，清理文件头注释。
3. 新增 CEF/LEEF/OCSF/NDJSON SIEM 导出器，对换行符（CR/LF）、管道符（|）与等号执行严格转义，阻断 SIEM 日志注入伪造。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态防篡改本地日志账本，所有审计流文件与 SIEM 导出路径均严格受限于 --data 沙箱，绝不写入宿主家目录。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `append_audit_event` | Append a structured audit event into the tenant-isolated SHA-256 hash-chained append-only ledger inside --data with atomic file locking and prev-hash linking. |
| `verify_audit_hashchain` | Verify cryptographic SHA-256 hash-chain integrity across all persisted audit log entries in --data, pinpointing the exact sequence number of any tampered, deleted, or reordered line. |
| `export_audit_siem` | Query and export persisted hash-chained audit events from --data in CEF, LEEF, OCSF, or NDJSON SIEM format. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool append_audit_event --data /path/to/tenant_data --input '{"action":"deploy","actor":"ops-bot","resource":"prod-api","outcome":"success"}'
node bin/cli.mjs --tool verify_audit_hashchain --data /path/to/tenant_data --input '{}'
node bin/cli.mjs --tool export_audit_siem --data /path/to/tenant_data --input '{"format":"ocsf"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
