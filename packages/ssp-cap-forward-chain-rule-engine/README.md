# 171 原子确定性前向链业务规则推理引擎

- **SSP 服务编号**：`ssp-cap-forward-chain-rule-engine`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`SQL_DATABASE_BI_ANALYTICS` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

内置 171 个确定性原子算子的前向链业务规则推理与 IR 编译引擎：在隔离 node:vm 沙箱（零进程/文件系统/网络访问）中确定性执行多跳业务规则推导，输出逐字节可复现的最终状态与完整触发轨迹。

### 核心能力亮点

1. 171 内置原子算子查询（`list_rule_engine_atoms`）：按分类或关键词检索布尔、算术、日期、集合、金融与统计原子定义。
2. 确定性前向链执行（`evaluate_forward_chain_rules`）：在零权限 `node:vm` 中编译并执行多跳规则 IR，输出完整 firing trace 与终止原因。

### 适用边界与已知局限

- **适用边界**：适用于定价折扣、风控分层、绩效评定等确定性前向链业务规则求值；强制 max_steps 步数熔断，不支持非确定性外部调用。
- 前向链循环推理受 max_steps（默认 100，最大 10000）硬限制，超限停止并返回 stopped_reason="max_iter"。
- 不支持原型链危险键（__proto__/constructor/prototype），输入事实对象在进入 VM 前自动剥离危险键。

### 上游修复与安全加固

1. 将 lib/chain_engine.js 与 lib/ir.js 中的全局导出标识符重命名为宿主中立的 ForwardChainEngine，清除全部宿主标识。
2. 移除依赖外部 LLM 的宿主插件与浏览器界面，改用零权限 node:vm 隔离上下文加载 atoms.js、chain_engine.js 与 ir.js。
3. 新增输入事实原型污染过滤、未知原子显式诊断拦截与除零异常结构化捕获。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 纯内存隔离 node:vm 规则推理服务（无 fs/process/net 访问权限），支持可选沙箱内规则/事实 JSON 文件读取，强制防原型污染与步数上限熔断。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `list_rule_engine_atoms` | List available deterministic rule-engine atoms (171 built-in operators), their categories, parameter signatures, and descriptions. |
| `evaluate_forward_chain_rules` | Execute a deterministic forward-chaining business rule graph (using the 171 built-in typed arithmetic/logic/date/collection/finance/stat atoms and IR compiler) against input facts and return derived conclusions plus full firing trace. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool list_rule_engine_atoms --data /path/to/tenant_data --input '{"category":"布尔"}'
node bin/cli.mjs --tool evaluate_forward_chain_rules --data /path/to/tenant_data --input '{"ir":{"logic_group":"demo","rules":[{"rule_id":"R1","priority":10,"condition":"state.get(\"x\",0) > 2","actions":[{"type":"assign","output":"answer","value":"\"yes\""}]}]},"facts":{"x":5}}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
