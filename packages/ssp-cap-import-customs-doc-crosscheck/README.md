# 进口关务四单一致性与 12 项申报要素校验引擎

- **SSP 服务编号**：`ssp-cap-import-customs-doc-crosscheck`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`MANUFACTURING_SCM_LOGISTICS_ERP` / `STATELESS`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

中国进口关务四单（商业发票、装箱单、提单、报关单）一致性交叉核对与 12 项法定申报要素完整性校验引擎：支持单证字段自动归一化比对、毛重>=净重物理不变量校验、10 位 HS 编码规范核验及合规门禁（CCC 证等）离线预检。

### 核心能力亮点

1. 四单一致性与物理重量不变量核对（`crosscheck_import_customs_docs`）：跨商业发票、装箱单、提单、报关单核对发票号、合同号、件数、毛净重（含 `gross_weight_kg >= net_weight_kg`）、金额、币种、HS 编码与原产国。
2. 12 项申报要素与合规门禁（`validate_customs_declaration_elements`）：校验 10 位 HS 编码、必填申报要素及 CCC 准入规则。

### 适用边界与已知局限

- **适用边界**：适用于结构化 JSON 进口四单与报关明细的离线预检；仅作关务申报前一致性自查，最终放行以海关审核为准。
- 不直接解析扫描 PDF 商业发票或提单图像，需由上游 OCR 提取为结构化四单 JSON 后传入。

### 上游修复与安全加固

1. 修复 lib/core/check.js 仅横向比对四单重量却遗漏毛重 >= 净重物理不变量的缺陷，对任意单证 net_weight_kg > gross_weight_kg 触发 HIGH 级违规。
2. 加固 lib/core/safe-path.js，新增导出目标文件 lstat 符号链接拦截，防止通过预置符号链接向 --data 外部写文件。
3. 增强 lib/core/set.js 与要素校验，对缺单及空/null 申报字段优雅报错并校验 10 位中国进口 HS 编码完整性。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 无状态离线关务校验服务，所有单证 JSON 读取与报告导出目录均严格限定在 --data 沙箱内，强制拦截路径穿越与符号链接逃逸。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `crosscheck_import_customs_docs` | Cross-check the 4 import customs documents (Commercial Invoice, Packing List, Bill of Lading, Customs Declaration) for HS code, quantity, value, currency, incoterm, container/B/L number, gross/net weight consistency (including gross >= net invariant), and 12 PRC declaration elements. |
| `validate_customs_declaration_elements` | Validate the 12 mandatory PRC customs import declaration elements (HS 10-digit code, brand, model, origin, specs, quantity/unit, etc.) and compliance v2 guards on line items. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool crosscheck_import_customs_docs --data /path/to/tenant_data --input '{"doc_set_path":"import-set.json"}'
node bin/cli.mjs --tool validate_customs_declaration_elements --data /path/to/tenant_data --input '{"items":[{"hs_code":"8471300000","brand":"Acme"}]}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
