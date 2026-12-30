# 全栈前后端 API 契约漂移与跨语言接口一致性审计引擎

- **SSP 服务编号**：`ssp-cap-api-contract-drift-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（含全部 17 个内嵌三方组件原文许可，详见 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

- **跨语言全栈路由清单扫描**：离线解析 Express/Fastify/Next.js/NestJS/FastAPI/Go Gin/Java Spring 后端路由与前端 `fetch`/`axios` 调用清单。
- **三方契约漂移审计**：对比后端实现、OpenAPI 3.x/Swagger 2.0 规范与前端调用方，确定性识别 HTTP 方法不匹配、未文档化接口、悬空调用及字段漂移。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool scan_api_endpoints --data /path/to/tenant_data --input '{"repo_path":"my_repo"}'
node bin/cli.mjs --tool check_contract_drift --data /path/to/tenant_data \
  --input '{"repo_path":"my_repo","openapi_path":"my_repo/openapi.yaml"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`scan_api_endpoints`、`check_contract_drift`。

## 已知边界与上游修复说明

- 纯离线静态分析模式，刻意禁用了原版出站 HTTP 请求与需 Pro 授权的本地录制型 Mock 服务，确保无外网 SSRF 风险。
- 新增仓库递归符号链接逃逸拦截与 OpenAPI 注释/描述提示注入标记。
