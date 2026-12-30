# 金融风控规则挖掘与并行 OR 规则树最优搜索

- **SSP 服务编号**：`ssp-cap-credit-risk-rule-mining`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、纯离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **风控样本质量审计**：自动识别数值/分类列、统计缺失率与基数，自动标记并剔除 ID/流水号、常量列、>90% 高缺失列与重复样本，严格校验二分类目标列（禁止全 0/全 1/多分类退化数据静默产出 `NaN`/`Infinity`）。
2. **单变量规则挖掘与并行 OR 树搜索**：基于紧凑位集（Bitset）遍历分位数双方向切分、类别单值/并集与缺失规则，计算 IV/Lift/Precision/Recall/F1，逐层扩展搜索最优并行 OR 拒绝规则集并在全量样本精确重算。
3. **离线可视化 HTML 报告**：零外部 CDN 依赖生成内联 SVG 散点图与 PR 曲线报告，全部用户数据字段严格 HTML 转义防 XSS。

### 适用边界与上游修复
- **适用边界**：面向 20 万行以内、二分类好坏标签（0/1、good/bad 等）的 UTF-8/UTF-8-BOM CSV 样本；强制上限 `max_depth <= 5`、`max_candidates <= 80` 防止宽表组合搜索爆炸。
- **上游修复**：剥离原版宿主插件与提示词壳层；补强 HTML 报告全字段转义；隔离数据画像与规则挖掘两次运行的列数组状态避免原地压缩干扰。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 输入 CSV 与输出 HTML 报告路径均严格限定在 `--data <tenant_dir>` 沙箱内，拦截路径穿越与符号链接逃逸（`E_SANDBOX_VIOLATION`）。
- 自动检测 CSV 表头与类别文本中的提示注入特征并记录于 `prompt_injection_flags`。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool profile_risk_dataset --data /path/to/tenant_data \
  --input '{"csv_path":"samples.csv","target_column":"bad_flag"}'
node bin/cli.mjs --tool mine_credit_risk_rules --data /path/to/tenant_data \
  --input '{"csv_path":"samples.csv","target_column":"bad_flag","max_depth":3,"out_html_path":"out/report.html"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
