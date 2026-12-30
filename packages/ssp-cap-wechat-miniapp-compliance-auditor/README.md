# 微信小程序提审合规与资源静态审计引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-wechat-miniapp-compliance-auditor`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖微信小程序提审合规静态审计引擎，离线扫描隐私敏感接口（wx.*）与 app.json requiredPrivateInfos 声明匹配、静默 fail 回调、主分包体积预算、未引用资源与提审阻断项。

### 可用边界

适用于微信小程序源码目录（含 app.json、.js/.ts/.wxml/.wxss 及静态媒体资源）的离线合规初检；动态拼接的资源文件名作为保守待复核清单输出，不自动删改源码。

### 已知局限

- 动态拼接的运行时图片路径可能出现在保守未引用资源提示中，仅供人工复核。
- 后台类目资质与真机隐私弹窗实际表现需结合平台人工核验。

### 上游缺陷修复与安全加固

1. 移除 resolveMiniRoot 中的 ~ 用户主目录展开逻辑，强制项目路径限定于 --data 沙箱内。
2. 在目录遍历 walk() 中加固符号链接逃逸校验，跳过任何指向项目根目录之外的符号链接。
3. 清除源码注释中的外部宿主与旧工具名残留。

---

## 系统接口说明

### 暴露工具列表

- `miniapp_privacy_audit`：Scan a WeChat Mini Program source tree for privacy-sensitive wx.* API calls, missing requiredPrivateInfos declarations in app.json, authorization hooks, and silent fail callbacks.
- `miniapp_asset_audit`：Audit Mini Program static image/audio asset budgets per main/subpackage, identify largest files, and detect unreferenced or broken asset paths.
- `miniapp_release_audit`：Run a combined pre-submission compliance audit checking app.json pages on disk, tabBar icons/limits, privacy declarations, asset budgets, and main/subpackage size caps.

### 多租户隔离与安全契约

- 无状态只读源码审计服务，严格限定 project_dir 在 --data 沙箱内，禁止 ~ 主目录展开、路径穿越与符号链接逃逸。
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
node bin/cli.mjs --tool miniapp_privacy_audit --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
