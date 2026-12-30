# 跨平台着色器AST转译与SPIR-V二进制编译引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-shader-cross-compiler`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P2
- **企业领域**：`MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖跨平台着色器 AST 转译与 SPIR-V 二进制编译引擎，纯内存将 GLSL 片元着色器转译为 HLSL（SM 5.0）、Metal Shading Language（MSL）、SPIR-V 二进制（0x07230203 魔数）与 SPIR-V 汇编，并提供有界步数 CPU 语义求值器。

### 可用边界

适用于片元着色器与 Shadertoy GLSL 子集的 AST 编译与语义验证；不覆盖完整 Khronos glslang 计算/光线追踪扩展或结构体数组。

### 已知局限

- 聚焦片元/Shadertoy GLSL 子集（不支持 struct 与非常量数组长度）。
- 递归语法解析限制最大嵌套深度 128 层，CPU 语义求值器强制限制最大步数防死循环。

### 上游缺陷修复与安全加固

1. 清除生成的 HLSL、MSL 与 SPIR-V 汇编头注释以及 8 个核心模块 JSDoc 中的外部宿主标识残留。
2. 在 shared/glsl-parse.js 递归下降解析器中新增最大嵌套深度上限（128），将深层括号攻击转化为干净的解析错误而非 V8 栈溢出。

---

## 系统接口说明

### 暴露工具列表

- `shader_cross_compile`：Parse a GLSL fragment / Shadertoy shader and cross-compile its typed AST into HLSL (SM 5.0), Metal Shading Language (MSL), SPIR-V binary (Uint32Array base64 with 0x07230203 magic), or SPIR-V assembly.
- `shader_semantic_evaluate`：Deterministically evaluate a GLSL fragment shader AST on CPU sample coordinates/uniforms (with bounded `maxSteps` loop cap) to inspect RGBA output values or verify semantic equivalence before/after shader edits.

### 多租户隔离与安全契约

- 纯内存无状态编译与求值服务，可选的输入 GLSL 文件与输出着色器文件严格限制在 --data 沙箱目录内。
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
node bin/cli.mjs --tool shader_cross_compile --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
