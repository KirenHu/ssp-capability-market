# 正则表达式灾难性回溯（ReDoS）Worker 隔离压测审计引擎

- **SSP 服务编号**：`ssp-cap-regex-redos-stress-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`CODE_AST_LINT_QUALITY` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

无状态正则表达式灾难性回溯（ReDoS）静态结构分析与 Worker 线程隔离压测审计引擎：支持对单条正则进行嵌套量词/歧义分支/重叠通配符检测及隔离线程耗时增长压测，并可批量扫描 JS/TS/Python 仓库中的正则风险。

### 核心能力亮点

1. 隔离压测（`redos_stress_regex`）：在独立 Worker 线程执行指数/多项式回溯探测，超限立即终止绝不阻塞主事件循环。
2. 仓库正则扫描（`redos_scan_repository`）：静态提取 JS/TS/Python 代码中的正则字面量与构造器，输出精确文件行号与修复建议。

### 适用边界与已知局限

- **适用边界**：适用于单条 JavaScript 正则表达式压测以及沙箱目录内 JS/TS/Python 源码静态扫描；压测超时上限 2000ms、单步 pump 重复次数上限 64，防止压测本身造成宿主机内存或 CPU 耗尽。
- 动态压测基于 V8 正则引擎行为，不同语言运行时（如 RE2 线性引擎）不存在同类回溯。
- 批量仓库扫描单次上限 500 个源码文件、单文件上限 1 MiB。

### 上游修复与安全加固

1. 移除上游宿主适配入口、Web 界面、HTTP 鉴权及写入用户家目录历史记录的有状态包装层，仅保留纯无状态扫描与 Worker 压测核心。
2. 在 server/profiler.mjs 与服务适配层强制校验 steps（单步 <= 64，长度 <= 16）与 timeout_ms（50..2000ms），彻底阻断 pump.repeat(n) 内存耗尽 DoS。
3. 对仓库扫描路径增加 --data 沙箱校验与越界符号链接拦截。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 完全无状态计算服务，正则压测运行于独立 node:worker_threads 并强制超时终止，仓库扫描严格限制在 --data 沙箱内并跳过越界符号链接。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `redos_stress_regex` | Perform static structural backtracking analysis and isolated worker_threads latency stress testing on a single regular expression without ever blocking the main event loop. |
| `redos_scan_repository` | Scan JS/TS/Python/Go/Java source files inside --data to extract regex literals/constructors, classify backtracking risk, and optionally stress-probe high-risk patterns in worker threads. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool redos_stress_regex --data /path/to/tenant_data --input '{"pattern":"^(a+)+$","timeout_ms":200}'
node bin/cli.mjs --tool redos_scan_repository --data /path/to/tenant_data --input '{"target_dir":"src","probe_high_risk":true}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
