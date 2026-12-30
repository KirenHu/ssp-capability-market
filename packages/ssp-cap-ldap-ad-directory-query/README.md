# 企业LDAP与AD目录查询引擎 (`ssp-cap-ldap-ad-directory-query`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-ldap-ad-directory-query`
- **业务域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`EXTERNAL_SERVICE_CLIENT`
- **能力概述**：基于零依赖纯 JS ASN.1/BER 协议栈的企业 LDAPv3 与 Active Directory 只读目录绑定、RFC 4515 防注入过滤转义及 AD 分页检索引擎。
- **适用边界**：支持对企业 LDAPv3 / Active Directory 目录执行 Simple Bind 与分页子树只读查询，内置 RFC 4515 特殊字符转义防注入保护。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 纯 TCP ASN.1/BER LDAPv3 模拟服务端完成绑定、分页检索及畸形 BER 帧边界校验。
  - 严格限定为只读目录查询服务（不含密码重置或目录条目修改操作），生产 Active Directory 环境建议强制启用 LDAPS（tls: true）。
  - 无任何外部 npm 依赖，绑定密码仅经由环境变量 LDAP_BIND_PASSWORD 运行时注入，不在磁盘落盘。

## 面向系统的标准调用接口

### 环境与凭证注入

- `LDAP_BIND_PASSWORD`: LDAP/AD Simple Bind 密码（仅内存使用，不落盘，错误自动脱敏）。
- `LDAP_HOST` / `LDAP_PORT` / `LDAP_BASE_DN` / `LDAP_BIND_DN`: 可选默认连接参数（也可通过工具入参覆盖）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool ldap_directory_readonly_query --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `ldap_directory_readonly_query`

Perform read-only LDAPv3/Active Directory simple bind and RFC 4515 escaped subtree search with AD paged-results control over raw ASN.1/BER.

- **输入 Schema**: `{"type":"object","required":["host","base_dn","action"],"properties":{"host":{"type":"string"},"port":{"type":"integer","minimum":1,"maximum":65535,"default":389},"tls":{"type":"boolean","default":false},"base_dn":{"type":"string"},"bind_dn":{"type":"string"},"action":{"type":"string","enum":["search_users","escape_filter"]},"query":{"type":"string"},"page_size":{"type":"integer","minimum":1,"maximum":500,"default":50}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":["object","array","string"]}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 凭据仅通过运行时环境变量或隔离配置注入，错误与日志输出自动脱敏。
