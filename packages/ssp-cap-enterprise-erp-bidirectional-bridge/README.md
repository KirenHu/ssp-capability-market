# 企业 ERP 双向集成服务（Odoo/HTTP 网关与审批回写）

- **SSP 服务编号**：`ssp-cap-enterprise-erp-bidirectional-bridge`
- **能力池 / 优先级**：B 池（需注入外部 ERP 凭据）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **双适配器受控接入**：支持 Odoo JSON-RPC 2.0（`common/login` + `object/execute_kw`）与企业自定义 HTTP Gateway，严格限制可访问实体与字段白名单。
2. **草稿/审批回写门禁与幂等账本**：提交回写（`commit`）必须显式传入 `approved=true`；入站事件经 `<dataDir>/erp-bridge/` JSONL 账本按 `delivery_id` 幂等去重，防重放写入。
3. **SSRF 拦截与密钥强度守护**：默认拒绝私有网段地址（私有部署需显式启用 `allow_private_network=true`），密钥文件长度不足 32 字符直接拒收，异常自动脱敏 `ERP_ODOO_PASSWORD` 与 HMAC 密钥。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查询本地账本状态
node bin/cli.mjs --tool erp_bridge_query_and_draft --data /path/to/tenant_data \
  --input '{"action":"status"}'

# 查询 Odoo 销售订单（通过环境变量注入 ERP_ODOO_PASSWORD）
node bin/cli.mjs --tool erp_bridge_query_and_draft --data /path/to/tenant_data \
  --input '{"adapter":"odoo","endpoint_url":"https://erp.example.com","action":"query","entity":"sales_order"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过 `127.0.0.1` 回环模拟 Odoo JSON-RPC 2.0 与 HTTP Gateway 服务端完成全链路验证。
- **上游核心修复**：永久剥离 `mock.js` 与宿主 `ingress.js`；移除宿主机家目录回退；将 `allowPrivateNetwork` 默认值收紧为 `false`；强化审批提交门禁与异常密钥脱敏。
