# Tree-sitter WASM 多语言函数圈复杂度与演进增量分析引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-treesitter-complexity-delta`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`CODE_AST_LINT_QUALITY`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

基于离线 Tree-sitter WASM 语法树的多语言函数圈复杂度、认知复杂度、最大嵌套深度、直接/互递归识别与代码演进增量分析引擎，支持 TypeScript、TSX、Python 与 Go。

### 可用边界

适用于 TypeScript（.ts/.mts/.cts）、TSX（.tsx）、Python（.py）与 Go（.go）源码文件的单版复杂度评估与前后快照增量比对；不支持 Java、Rust、C/C++ 等未内置语法树的文件类型。

### 已知局限

- 内置 Tree-sitter WASM 语法仅覆盖 TypeScript、TSX、Python、Go 四种语言，其余扩展名将显式标记为 unsupported 跳过。
- 存在严重语法错误的源码文件将返回 status="not_analyzed"（reason="parse_error"）并安全释放 WASM 内存。

### 上游缺陷修复与安全加固

1. 剥离全部宿主会话、RPC、UI 与存储封装，消除 55 个非必要传递依赖，仅保留 4 个纯 MIT 运行时依赖与 3 个 MIT WASM 语法包。
2. 所有磁盘源码读取强制绑定 --data 沙箱目录并拦截相对穿越、绝对越界与逃逸符号链接。

---

## 系统接口说明

### 暴露工具列表

- `ast_complexity_analyze`：Parse TypeScript, TSX, Python, or Go source files with offline Tree-sitter WASM grammars to measure per-function cyclomatic/cognitive complexity, nesting depth, and direct/mutual recursion.
- `ast_complexity_delta`：Compare before/after snapshots of TypeScript, TSX, Python, or Go files using syntax fingerprints to compute exact scope-level complexity deltas and regressions.

### 多租户隔离与安全契约

- 无状态静态 AST 分析服务，所有文件或目录读取均严格限定在 --data 沙箱目录内，零磁盘写入，自动拦截路径穿越与符号链接逃逸，并对非信任代码路径进行文本安全检查。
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
node bin/cli.mjs --tool ast_complexity_analyze --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
