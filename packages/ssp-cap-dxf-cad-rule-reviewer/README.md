# 工程 CAD（ASCII DXF）几何实体解析与规则合规审查引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-dxf-cad-rule-reviewer`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`DIAGRAM_MERMAID_CAD_RENDER`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖工程 CAD（ASCII DXF）几何实体解析与合规规则审查引擎，支持图层清单、实体统计、边界盒计算、文本注释 SHA-256 脱敏摘要以及零长度图元、重复几何体、必选/禁用图层等规则审计。

### 可用边界

适用于标准 ASCII DXF 工程图纸（含 LINE、LWPOLYLINE、CIRCLE、ARC、TEXT、MTEXT、POINT、INSERT 等实体）；Binary DXF 与专有 DWG 需先转换为 ASCII DXF。

### 已知局限

- 仅支持 ASCII DXF，检测到 NUL 字节或 Binary DXF 头将显式拒绝。
- TEXT/MTEXT 标注内容按 SHA-256 摘要脱敏返回，避免图纸敏感注释原文外泄。

### 上游缺陷修复与安全加固

1. 加固 LWPOLYLINE 解析对 X/Y 顶点配对数量不一致（xs.length !== ys.length）与非数值坐标的校验，输出 CAD-PARSE-NUMBER 诊断告警并避免 NaN 污染边界盒。
2. 将 workspaceRoot 严格锁定至 --data 沙箱根目录，阻断越界路径与符号链接逃逸，并强制校验最大文件字节上限。

---

## 系统接口说明

### 暴露工具列表

- `review_dxf_cad_drawing`：Parse an ASCII DXF engineering drawing inside --data (or inline ASCII DXF text), summarize layers/entities/bounding box (with SHA-256 text redaction), and evaluate engineering CAD compliance rules (zero-length entities, duplicate geometry, layer naming, required layers).
- `inspect_dxf_entities`：Extract structured layer inventory, entity type counts, extents/bounding box, and redacted annotation digests from an ASCII DXF file inside --data.

### 多租户隔离与安全契约

- 无状态只读图纸审查服务，workspaceRoot 永久绑定至 --data，通过 realpath  containment 与文件字节上限阻断符号链接逃逸及大文件 DoS。
- 所有读写路径必须落在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内；越界相对路径（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接统一返回 `E_SANDBOX_VIOLATION`。

### CLI 接口

```bash
# 运行环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 输出完整能力清单
node bin/cli.mjs --manifest

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 调用指定工具
node bin/cli.mjs --tool review_dxf_cad_drawing --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
