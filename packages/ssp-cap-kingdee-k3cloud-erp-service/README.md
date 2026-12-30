# 金蝶云星空 ERP 业务单据接口服务

- **SSP 服务编号**：`ssp-cap-kingdee-k3cloud-erp-service`
- **能力池 / 优先级**：B 池（需注入外部 ERP 凭据）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **标准 K/3 Cloud WebAPI V9.1 接入**：支持 `LoginByAppSecret` 与 `ValidateUser` 两种认证方式，自动提取并复用 `kdservice-sessionid` 会话 Cookie，覆盖单据查询、查看、保存、提交、审核与删除操作。
2. **默认 SSRF 防护与写操作审批门禁**：默认拦截 `127.0.0.1`、`169.254.169.254` 等内网/元数据地址及 `file://` 等非法协议（私有化部署需显式传入 `allow_private_network=true`）；所有变更操作必须显式携带 `approved=true`。
3. **凭据零落盘与异常脱敏**：会话与密钥仅驻留单次请求内存，所有错误信封自动脱敏 `appSecret` 与 `password`。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查询本地客户端状态
node bin/cli.mjs --tool kingdee_k3cloud_erp_ops --data /path/to/tenant_data \
  --input '{"action":"status"}'

# 执行单据查询（通过环境变量注入 KINGDEE_BASE_URL/KINGDEE_ACCT_ID/KINGDEE_USER/KINGDEE_APP_ID/KINGDEE_APP_SECRET）
node bin/cli.mjs --tool kingdee_k3cloud_erp_ops --data /path/to/tenant_data \
  --input '{"action":"query","form_id":"SAL_SaleOrder","field_keys":"FID,FBillNo","limit":20}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过本机 `127.0.0.1` 回环模拟金蝶 K/3 Cloud WebAPI 服务端完成全链路协议与安全测试。
- **上游核心修复**：剥离生产环境 mock 传输并移除静态导出；新增 `allowPrivateNetwork` 显式 opt-in 开关（默认 `false`）；新增写操作 `approved=true` 门禁及异常密钥脱敏。
