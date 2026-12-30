# 自动化测试不稳定用例（Flaky Test）批量复跑与统计隔离引擎

- **SSP 服务编号**：`ssp-cap-flaky-test-statistical-detector`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`API_OPENAPI_TEST_DEVOPS` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（已完整离线内置 Linux 双架构 npm 运行时依赖、零桌面 GUI/Office，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

自动化测试不稳定用例（Flaky Test）批量复跑与统计隔离引擎：支持受控并发复跑 node:test / Vitest / Jest / pytest 用例、确定性解析 JUnit XML / TAP v13-v14 / JSON 测试报告、自动脱敏错误日志中的凭证，并基于租户隔离文件锁维护 Flaky 隔离台账与历史统计。

### 核心能力亮点

1. 批量复跑分类（`flaky_detect`）：多轮受控并发执行测试目标，自动识别 `stable-pass` / `stable-fail` / `flaky` 并计算 `flakeRate`，错误日志自动脱敏密钥。
2. 零子进程报告解析（`flaky_parse_report`）：离线解析 JUnit XML、TAP v13/v14 与 Vitest/Jest JSON 报告，对截断 XML 与 TAP Bail out! 故障安全处理。
3. 隔离台账治理（`flaky_quarantine_ledger`）：基于文件锁维护租户隔离的 quarantine / clear / history / report 台账。

### 适用边界与已知局限

- **适用边界**：适用于沙箱工作区内确定性多轮复跑测试与报告解析；内置 node:child_process（shell:false）子进程适配器，强制拒绝以连字符开头的目标参数以防选项注入。
- 运行 pytest/vitest/jest 需目标测试框架在离线运行环境内已就绪；node:test 在 Node >= 22 离线开箱即用。
- 单次复跑并发上限 4、最大轮次 50，单份报告上限 8 MiB。

### 上游修复与安全加固

1. 剥离上游宿主入口、审批流与前端界面，完全移除外部宿主更新器依赖，仅保留 proper-lockfile@4.1.2 及其 3 个轻量传递依赖。
2. 重写 lib/config.js 默认存储路径与 lib/adapters.js 临时报告路径，彻底移除原家目录与系统临时目录写入，强制全部落盘至 --data/.flakefinder/。
3. 内置无 shell 的标准 node:child_process.spawn 适配器，并在入口层前置拦截 --eval/-r 选项注入与路径穿越。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态本地台账服务，隔离清单与历史文件原子加锁写入 --data/.flakefinder，临时测试报告写入 --data/.flakefinder/tmp，所有 repo_dir/target/report_path 严格校验沙箱边界。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `flaky_detect` | Re-run a test target N times (node:test, vitest, jest, or pytest) with controlled concurrency, optional order shuffling/seed, and early-stop modes to classify tests as stable-pass, stable-fail, or flaky. |
| `flaky_parse_report` | Deterministically parse raw JUnit XML, TAP v13/v14, or Vitest/Jest JSON test reports and compute per-case status and failure signatures without executing any subprocess. |
| `flaky_quarantine_ledger` | Manage the tenant-isolated flaky test quarantine ledger and stability history (quarantine, clear, history, report). |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool flaky_detect --data /path/to/tenant_data --input '{"repo_dir":"proj","target":"test/sample.test.mjs","framework":"node","runs":4}'
node bin/cli.mjs --tool flaky_parse_report --data /path/to/tenant_data --input '{"report_path":"junit.xml","format":"junit"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
