# 国标 GB/T 1526 工程流程图纯矢量 SVG 编译渲染引擎

- **SSP 服务编号**：`ssp-cap-gbt1526-flowchart-svg`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（零外部运行时依赖，支持 Linux `x86_64` 与 `aarch64` 离线运行）

## 面向产品的业务能力说明

- **国标 GB/T 1526-1989（ISO 5807）矢量出图**：纯离线将 Mermaid `flowchart`/`graph` 源码编译为标准工程流程图 SVG，内置起止框、处理框、菱形判断、平行四边形 I/O、子程序等国标图形与中文字宽排版。
- **自动多页拆图与几何自检**：支持 A4/A4L/A3/A3L 图幅自动分页、图框页码与换页连接符，并内置节点重叠与越界自检及 SVG XML 防 XSS 转义。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool render_gbt1526_flowchart_svg --data /path/to/tenant_data \
  --input '{"source":"flowchart TD\n  A([开始]) --> B[处理] --> C([结束])","paper":"A4","out_svg_path":"out/flow.svg"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`render_gbt1526_flowchart_svg`。

## 已知边界与上游修复说明

- 专注于 GB/T 1526 工程流程图（`flowchart`/`graph` 语法），不渲染时序图/甘特图/ER 图。
- 已剥离外部宿主注册层并强化非流程图语法与空输入的显式报错拒绝。
