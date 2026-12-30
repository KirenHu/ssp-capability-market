# AI 搜索可读性审计与 llms.txt/JSON-LD 生成引擎

- **SSP 服务编号**：`ssp-cap-geo-seo-citability-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域 / 状态模型**：`MARKETING_CONTENT_POSTER_DESIGN` / `STATEFUL_LOCAL_STORE`
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 GUI/Office、完全离线运行，通过真实 Linux `x86_64` 与 `aarch64` 无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 一、产品能力与适用边界

AI 搜索可读性（GEO/SEO）离线审计与 llms.txt / ai.txt / Schema.org JSON-LD 生成引擎：本地扫描网站与文档仓库，评估 AI 爬虫策略、标题层级、结构化数据与引文清晰度，输出分维度得分、历史趋势快照与标准草案文件。

### 核心能力亮点

1. 离线可读性审计（`audit_repo_citability`）：多维度评估文档结构、robots.txt、llms.txt 与 JSON-LD，并将历史得分快照写入租户隔离存储。
2. 标准文件生成（`generate_llms_and_jsonld`）：离线生成 `llms.txt`、`llms-full.txt`、`ai.txt` 与经过事实核验的 `structured-data.jsonld`。
3. 趋势回溯（`list_citability_audit_history`）：查询租户沙箱内历史审计记录与得分变化。

### 适用边界与已知局限

- **适用边界**：适用于本地网站或文档源码仓库的离线 GEO/SEO 静态审计与产物生成；不发起任何外网抓取或在线爬虫请求。
- 仅审计本地沙箱内的静态文档与源码仓库，不执行在线 HTTP 抓取。
- 当容器内无 git 二进制时，最近提交时间元数据优雅降级跳过而不中断审计。

### 上游修复与安全加固

1. 重写 dist/src/core/store.js::stateRoot() 与 generate.js::defaultOutDir()，彻底移除上游默认家目录与系统临时目录回退，强制全部持久化写入 --data/store 与 --data/generated。
2. 清理 generate.js、rules.js、rules-helpers.js、engine.js、index.js 中的宿主品牌标识与匹配规则。
3. 强制通过 --data 沙箱约束 project_dir 与 out_dir，拦截路径穿越与越界符号链接。

## 二、系统接口与调用契约

### 多租户沙箱隔离

- 有状态本地审计存储服务，历史快照与生成产物严格限定在 --data/store 与 --data/generated 内，严禁访问用户家目录或宿主机临时目录。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### 标准工具清单

| 工具名称 | 说明 |
| --- | --- |
| `audit_repo_citability` | Scan a local website/documentation repository inside --data, evaluate GEO/SEO citability rules (robots.txt AI crawlers, llms.txt, JSON-LD, heading hierarchy, metadata), compute score, and persist audit history snapshot in --data store. |
| `generate_llms_and_jsonld` | Generate standards-compliant `llms.txt`, `robots.txt` AI-bot directives, and Schema.org JSON-LD draft files for a local site repository inside --data. |
| `list_citability_audit_history` | Query persisted historical GEO/SEO audit snapshots and score trend deltas from the tenant-isolated --data store. |

### CLI 调用方式

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看服务清单与工具定义
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools
node bin/cli.mjs --tool audit_repo_citability --data /path/to/tenant_data --input '{"project_dir":"site","save_snapshot":true}'
node bin/cli.mjs --tool generate_llms_and_jsonld --data /path/to/tenant_data --input '{"project_dir":"site","out_dir":"generated/site"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
