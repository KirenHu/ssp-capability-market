# 大模型微调语料质量门禁、显存与训练成本核算引擎

- **SSP 服务编号**：`ssp-cap-llm-finetune-dataset-gate`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`DETERMINISTIC_MATH_STATS_VALIDATION` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

大模型微调语料质量门禁、三档显存与训练成本核算及效果验收闸门引擎：离线完成 JSONL 语料六项确定性体检（结构、空轮次、超长异常、精确与 Jaccard 近似去重、标签均衡、SHA-256 快照）、三档 token 与费用估算（未提供单价明确返回 unknown 绝不伪造 0）及微调前后效果统计验收判定。

### 核心能力亮点

1. 语料六项质检（`finetune_dataset_audit`）：自动校验 JSONL 行结构、空回复、长度离群、精确与近似重复率、标签均衡及内容指纹。
2. 三档成本与训练计划（`finetune_cost_and_plan`）：输出最省/推荐/保守三档估算与确定性 runId，未填单价诚实返回 `unknown`。
3. 微调验收闸门（`finetune_eval_gate`）：结合样本量噪声带判定 `improved` / `flat` / `regressed`。

### 适用边界与已知局限

- **适用边界**：适用于微调启动前的语料质检、预算核算与训练后评测验收；不发起实际模型训练或外部 API 调用。
- Token 数采用确定性启发式估算（chars / 2.5），与特定模型 BPE 分词器存在约 ±10% 偏差。
- 近似重复 Jaccard 采样默认比对前 400 条样本以保证确定性响应速度。

### 上游修复与安全加固

1. 移除上游宿主适配插件与内置 CLI，清理 lib/finetune.mjs、lib/format.mjs、lib/cost.mjs、lib/dataset.mjs 中的宿主标识与配置注释。
2. 强制通过 --data 沙箱校验 dataset_path，拦截路径穿越与越界符号链接。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线计算服务，所有可选 JSONL 语料文件均严格从 --data 沙箱目录只读加载，零磁盘写入。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `finetune_dataset_audit` | Run 6 deterministic quality checks on an LLM fine-tuning JSONL dataset (schema validity, empty turns, length outliers, exact & near-duplicate Jaccard rate, label balance, and SHA-256 dataset snapshot). |
| `finetune_cost_and_plan` | Compute deterministic 3-tier token & cost estimates (lean/recommended/conservative, outputting 'unknown' rather than 0 when unit price is omitted) and generate a reproducible training plan with deterministic runId. |
| `finetune_eval_gate` | Evaluate pre- vs post-fine-tuning benchmark scores with sample-size noise band to return a deterministic release gate verdict (improved / flat / regressed). |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool finetune_dataset_audit --data /path/to/tenant_data --input '{"dataset_path":"train.jsonl"}'
node bin/cli.mjs --tool finetune_eval_gate --data /path/to/tenant_data --input '{"before_score":72.5,"after_score":78.4,"eval_samples":500}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
