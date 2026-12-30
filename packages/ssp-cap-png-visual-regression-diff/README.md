# PNG 界面视觉回归像素比对与 DOM 结构差异审计引擎

- **SSP 服务编号**：`ssp-cap-png-visual-regression-diff`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **开源许可**：MIT（含全部 23 个内嵌三方组件原文许可，详见 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

- **无头像素级视觉回归比对**：离线对基线与候选 PNG 截图执行 YIQ 感知色差比对，支持忽略区域掩码、差异包围盒定位、差异比例门控与差异热力图 PNG 导出。
- **DOM 失效选择器修复与用户旅程编译**：基于 HTML DOM 结构分析排序推荐替代定位器，并可将声明式 YAML/JSON 旅程编译为 Playwright 测试脚本。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool compare_visual_png --data /path/to/tenant_data \
  --input '{"baseline_path":"base.png","candidate_path":"cand.png","out_diff_path":"out/diff.png","threshold":0.1,"max_diff_percent":0.5}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

暴露工具：`compare_visual_png`、`heal_broken_selectors`、`compile_user_journey`。

## 已知边界与上游修复说明

- 底层内嵌引擎的 `compare_visual_png` 无限次可用；`compile_user_journey`（1 个旅程）与 `heal_broken_selectors`（1 个页面）受上游免费额度门控。
- 已禁用本地 HTTP Studio 与跨宿主安装器，强制将运行状态隔离于 `--data/.state`，并补齐 PNG 尺寸不匹配保护与越界忽略区域裁剪。
