# C/C++ Tree-sitter 函数签名解析与 Doxygen 注释同步校验引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-cpp-doxygen-signature-sync`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`CODE_AST_LINT_QUALITY`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22 + Python >= 3.10（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

基于离线 Tree-sitter-cpp 原生双架构轮子的 C/C++ 函数签名解析与 Doxygen 注释同步校验引擎，精准提取模板参数、返回值、const/noexcept 修饰与参数漂移（缺失/陈旧 @param、@tparam、@return）并生成统一补丁。

### 可用边界

适用于 C/C++ 源码与头文件（.c/.h/.cpp/.hpp/.cc/.cxx）的函数签名提取与 Doxygen 注释漂移检查；已内置 Linux x86_64 与 aarch64 双架构 manylinux 离线轮子。

### 已知局限

- 依赖预编译重度宏展开的非常规函数声明可能需先经预处理或仅按字面 AST 解析。
- 非 UTF-8 编码文件按 GBK/replace 容错解码，不会因注释中存在非 UTF-8 字节崩溃。

### 上游缺陷修复与安全加固

1. 剥离会修改本机编辑器配置目录的 snippet 安装脚本与宿主包装，移除 SKIP_DIRS 中的旧宿主隐藏目录名。
2. 在目录扫描 scan_tree 中增加 followlinks=False 与 realpath 沙箱边界校验，阻断指向 --data 外部的符号链接遍历与越界落盘。
3. 增强模板参数提取与陈旧 @param / 缺失 @tparam 漂移检测，保障现代 C++20 模板签名审计准确度。

---

## 系统接口说明

### 暴露工具列表

- `parse_cpp_function_signatures`：Parse C/C++ source/header files inside --data (or inline C++ code) with tree-sitter-cpp to extract exact function/method signatures, template parameters, return types, const/noexcept qualifiers, and existing Doxygen blocks.
- `audit_and_generate_doxygen`：Audit Doxygen comment drift against actual C/C++ function signatures (missing/stale `@param`, `@tparam`, `@return`) and generate synchronized Doxygen comment blocks or unified diffs inside --data.

### 多租户隔离与安全契约

- 无状态静态代码分析服务（apply 模式仅在 --data 内原地更新目标文件），所有文件与目录参数严格限制在 --data 沙箱内并阻断逃逸符号链接。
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
node bin/cli.mjs --tool parse_cpp_function_signatures --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
