# 立创商城电子元器件选型与 BOM 成本核验服务

- **SSP 服务编号**：`ssp-cap-lcsc-electronic-bom-sourcing-service`
- **能力池 / 优先级**：B 池（需对接外部目录端点）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零 Chrome/GUI、已通过真实 Linux `x86_64` 与 `aarch64` 无网容器 127.0.0.1 回环模拟验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **元器件目录检索与详情查询**：按关键字或立创 C 编号（支持 4–11 位长编号）检索封装、库存、PCBA 产线适配（经济/标准 SMT）及 USD 阶梯单价，严禁跨币种静默混算。
2. **BOM 表格解析与阶梯成本核算**：兼容中英文表头、无表头及 UTF-8 BOM 格式 CSV，自动报告未命中 C 编号的跳过行并按单板/多板用量匹配阶梯单价。
3. **PDF 魔数校验与无头防呆**：下载数据手册时校验 `%PDF-` 文件头，拒绝被伪装成 `.pdf` 的 JSON/HTML 报错体，所有输出严格限定在租户 `--data` 沙箱目录内。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 解析 BOM CSV（纯离线）
node bin/cli.mjs --tool lcsc_bom_sourcing_audit --data /path/to/tenant_data \
  --input '{"action":"parse_bom","bom_csv_path":"bom.csv"}'

# 执行 BOM 核价或数据手册下载（可通过 base_url 指向企业内网代理或回环地址）
node bin/cli.mjs --tool lcsc_bom_sourcing_audit --data /path/to/tenant_data \
  --input '{"action":"bom_check","bom_csv_path":"bom.csv","boards_count":10,"base_url":"http://127.0.0.1:8080"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

## 已知边界与上游修复说明

- **验证说明**：仅本地模拟（未连接生产外部凭证）；无网容器测试通过 `127.0.0.1` 回环模拟 JLCPCB/LCSC/PDF 服务端验证搜索、BOM 核价、WAF 降级与防伪 PDF 下载。
- **上游核心修复**：永久剥离 `cn.js` 并锁定 `cnRender: false` / `datasheetChromeFallback: false`；重写 `resolveOutDir` 严格绑定 `--data` 沙箱并移除 `~` 与 `process.cwd()` 越界写入。
