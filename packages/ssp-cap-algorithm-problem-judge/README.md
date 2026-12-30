# 算法题库构造、数据压测、本地评测与 OJ 打包发布引擎 (`ssp-cap-algorithm-problem-judge`)

## 面向产品的业务能力说明

- **能力标识**：`ssp-cap-algorithm-problem-judge`
- **业务域**：`VERTICAL_INDUSTRY_SCIENCE_EDU_MED`
- **状态模型**：`STATEFUL_LOCAL_STORE`
- **能力概述**：面向算法竞赛与教学评测的无头题库构造、数据合法性检查、本地 Python 标准库校验及 HOJ/DOMjudge 外部评测机同步服务。
- **适用边界**：支持严格隔离在 --data 内的题目工作区状态诊断、题目元数据与测试数据校验、纯 Python 标准库无依赖评测及 HOJ/DOMjudge 接口对接。
- **已知限制与验证口径**：
  - 仅本地模拟（未连接生产外部凭证）：离线验证通过容器内 127.0.0.1 回环模拟服务端完成协议与边界校验，生产部署需由宿主注入租户外部凭据与端点。
  - 已永久移除桌面端 Web 面板、xdg-open 浏览器拉起及在线自更新模块，无头容器调用 panel/desktop/update 均安全拒绝。
  - 外部 OJ 同步需由宿主提供目标 HOJ/DOMjudge 地址与凭据；默认离线测试仅连接 127.0.0.1 回环模拟 OJ 服务。

## 面向系统的标准调用接口

### 环境与凭证注入

- `AHO_HOME` / `AHO_ROOT`: 由服务自动绑定至 `--data/aho-home` 与 `--data/workspace`（不回退至宿主机主目录）。
- `OJ_BASE_URL` / `OJ_TOKEN`（或 `OJ_USERNAME` / `OJ_PASSWORD`）: 可选外部 HOJ/DOMjudge 服务地址与鉴权凭据（运行时注入，不落盘）。

### 标准 CLI 调用

```bash
# 1. 环境自检与合规校验
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 2. 查询服务清单与工具列表
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 3. 执行标准能力工具
node bin/cli.mjs --tool algo_problem_judge_ops --data /path/to/tenant_data --input '{}'
```

### 标准 MCP Stdio 服务

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

### 暴露工具列表

### `algo_problem_judge_ops`

Inspect algorithm problem workspace status, validate test-case data/constraints, execute local Python stdlib judging/batch-check workflows inside --data, and interact with HOJ/DOMjudge APIs.

- **输入 Schema**: `{"type":"object","required":["action"],"properties":{"action":{"type":"string","enum":["status","doctor","check_problem","list_environments","judge_sync"]},"workspace_dir":{"type":"string","default":"workspace","description":"Relative path inside --data"},"problem_id":{"type":"string"},"oj_base_url":{"type":"string","description":"Optional HOJ/DOMjudge API URL"}}}`
- **输出 Schema**: `{"type":"object","required":["ok","action","data"],"properties":{"ok":{"type":"boolean"},"action":{"type":"string"},"data":{"type":"object"}}}`

### 租户目录沙箱与安全基线

- 全部本地配置、缓存与文件读写严格限制在 `--data <tenant_dir>`（或 `SSP_DATA_DIR`）沙箱目录内。
- 越权路径（`../`、绝对系统路径、符号链接逃逸）统一抛出 `E_SANDBOX_VIOLATION` 并拒绝访问。
- 外部凭据仅通过运行时环境变量或隔离调用参数注入，错误与日志输出自动脱敏。
