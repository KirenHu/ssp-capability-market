# Excel 工作簿原生读写与公式计算引擎

- **SSP 服务编号**：`ssp-cap-xlsx-native-engine`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零 LibreOffice/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **原生 OOXML 工作簿创建与保真读写**：纯 JavaScript 构建与解析标准 `.xlsx`/`.xlsm` 包，按脏部件增量序列化，完好保留未修改工作表、图表、数据透视表、宏（VBA）及样式。
2. **结构化编辑与自动公式平移**：支持单元格写值/写公式、批量样式预设、合并单元格校验、行列插入与删除，并自动同步平移受影响的公式引用、定义名称、表格区域、条件格式与图表系列。
3. **内置纯 JS 公式重算与错误审计**：支持离线计算常用汇总、条件统计、查找、日期、文本及结构化表格公式并将结果写回 `<v>` 缓存；遇到循环引用与 `#DIV/0!`、`#REF!` 等错误可确定性终止并输出审计报告。
4. **租户级备份与操作审计**：所有写操作默认先在 `<dataDir>/.ssp-xlsx/backups/` 生成原子备份并记录 `<dataDir>/.ssp-xlsx/audit.jsonl` 变更轨迹，不污染宿主机目录。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 所有输入输出路径与工作簿备份/审计状态严格限定在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内。
- 强制拦截 `~` 家目录展开、相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节及逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。
- 禁止 XML 外部实体展开（XXE 安全），并对读取的单元格文本执行提示注入扫描，在 `prompt_injection_flags` 中显式标记。

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 创建工作簿
node bin/cli.mjs --tool xlsx_create_workbook --data /path/to/tenant_data \
  --input '{"file_path":"reports/q1.xlsx","sheets":[{"name":"Summary","rows":[["项目","金额"],["研发",1200],["运营",800]]}]}'

# 检查结构或读取值与公式
node bin/cli.mjs --tool xlsx_inspect_and_read --data /path/to/tenant_data \
  --input '{"file_path":"reports/q1.xlsx","mode":"both","sheet":"Summary","range":"A1:B4"}'

# 原子编辑（删除行自动平移公式）并离线重算与备份
node bin/cli.mjs --tool xlsx_edit_and_recalc --data /path/to/tenant_data \
  --input '{"file_path":"reports/q1.xlsx","operations":[{"op":"set","sheet":"Summary","range":"B4","formulas":[["=SUM(B2:B3)"]]}],"recalculate":true,"backup":true}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **已知边界**：
  - 本引擎为无头纯离线 OOXML 服务，已剥离依赖 LibreOffice 的旧格式 `.xls`/`.ods` 转换、PNG 视觉渲染与 PDF 导出；传入旧版二进制 `.xls` 或加密工作簿将返回类型化错误。
  - 内置公式引擎不执行易失性函数、外部工作簿链接与旧式 CSE 数组公式，且不执行 VBA 宏。
- **上游核心修复**：
  1. 修复上游 `fsutil.js::resolveFilePath` 展开 `~` 至宿主家目录以及 `sandbox.js` 在无外部策略时默认放行全盘写入的高危安全漏洞，统一绑定至 `--data` 沙箱。
  2. 将默认状态目录重命名为 `.ssp-xlsx/`，消除 `os.tmpdir()` 外溢路径及默认批注作者/提示文案中的宿主标识残留。
  3. 剥离桌面桥接模块并增强原子写入的父目录自动创建能力。
