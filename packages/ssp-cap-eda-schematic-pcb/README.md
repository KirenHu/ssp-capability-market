# 电子电路原理图、网表仿真与 PCB 规则校验引擎

- **SSP 服务编号**：`ssp-cap-eda-schematic-pcb`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **原理图设计与电气检查（ERC）**：支持离线构建、校验、审查原理图 JSON，派生网表与 BOM CSV，导出标准 EDIF 2.0.0 与矢量 SVG（自动 XML 防 XSS 转义）。
- **4 态（0/1/X/Z）数字电路仿真**：支持组合逻辑（含振荡环路迭代上限）、时钟时序（含周期上限保护）及 Testbench 自动化验证。
- **双层 PCB 转换与 DRC**：支持原理图一键转双层 PCB、自动布线、飞线连通性检查、DRC 规则校验与 PCB SVG 渲染。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool schematic_build_and_verify --data /path/to/tenant_data --input '{"action":"library"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`schematic_build_and_verify`、`simulate_digital_circuit`、`pcb_layout_route_drc`。

## 已知边界与上游修复说明

- 仅覆盖 4 态数字逻辑仿真，不执行连续模拟电路 SPICE 求解；时序周期受最大安全上限约束。
- 已剥离旧宿主适配层，全部文件导入/导出严格限定在 `--data` 租户沙箱内。
