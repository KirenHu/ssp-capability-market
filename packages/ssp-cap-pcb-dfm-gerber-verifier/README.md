# PCB 电气核算与 Gerber 几何核验引擎

- **SSP 服务编号**：`ssp-cap-pcb-dfm-gerber-verifier`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22 + Python 3.11（全离线内置 Linux `x86_64` 与 `aarch64` 双架构 `pillow==13.0.0` 轮子，已通过真实双架构无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

### 核心业务能力
1. **PCB 电气与工艺核算**：基于 IPC-2221、Hammerstad-Jensen 微带阻抗模型与 IPC-7525C 快速核算线宽/载流、单端/差分阻抗及钢网开孔面积比。
2. **Gerber 独立栅格几何核验**：脱离 EDA 软件，通过离线 Pillow 栅格化独立检出板框尺寸、丝印压阻焊开窗重叠面积与坐标簇、阻焊/钢网与铜焊盘对位偏差及钻孔刀具统计。
3. **PCB 离线快照 DFM 审计**：分析线宽直方图、突然变细瓶颈段、过孔统一率与同网/异网盘中孔冲突。

### 适用边界与上游修复
- **适用边界**：纯离线工作模式，移除桌面 EDA 实时桥接；栅格核验强制限制 `scale ∈ [10, 100]` 防止内存耗尽。
- **上游修复**：剥离 `lc_gateway.py` 并将 `pcb_audit.py` 改为强离线快照输入且兼容 `tracks` 字段别名与空宽度容错；在 `pcb_calc.py` 与封装层补齐正值物理量域校验杜绝 `ZeroDivisionError`/`math domain error`；加固 `gerber_check.py` 缺失板框诊断与 `scale` 上限保护。

## 面向系统的标准调用接口

### 多租户隔离与安全机制
- 全部路径参数经沙箱校验限定在 `--data <tenant_dir>` 内，路径穿越与逃逸符号链接返回 `E_SANDBOX_VIOLATION`；子进程固定 `HOME=<dataDir>` 与 `PCB_MEMORY_HOME=<dataDir>/memory`，绝不写入宿主机家目录。

### CLI 调用
```bash
node bin/cli.mjs --self-check --data /path/to/tenant_data
node bin/cli.mjs --tool pcb_electrical_calc --data /path/to/tenant_data \
  --input '{"subcommand":"width","current":2.0,"oz":1,"dT":10,"layer":"outer"}'
node bin/cli.mjs --tool verify_gerber_dfm --data /path/to/tenant_data \
  --input '{"gerber_dir":"gerbers","scale":50,"out_json_path":"out/gerber_report.json"}'
node bin/cli.mjs --tool audit_pcb_snapshot --data /path/to/tenant_data \
  --input '{"snapshot_path":"snap.json"}'
```

### Stdio MCP 服务调用
```bash
node bin/mcp.mjs --data /path/to/tenant_data
```
