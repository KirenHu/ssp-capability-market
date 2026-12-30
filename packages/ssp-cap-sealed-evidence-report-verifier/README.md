# 研究报告不可篡改证据账本与离线验真引擎

- **SSP 服务编号**：`ssp-cap-sealed-evidence-report-verifier`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、纯 ESM 与 `node:crypto`、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **防篡改密码学封存校验**：独立重算 `manifest.json` 封存 SHA-256、`report.md` 正文哈希、`verification.jsonl` / `disconfirmation.jsonl` 审计日志哈希与 `manifest.files` 全量封存文件字节长度与哈希，单字节篡改或目录内注入未封存文件即刻阻断。
2. **Ed25519 离线签名与验签**：基于 Node.js 内置 `node:crypto` 支持对封存报告 `manifest.json` 生成独立 `signature.json` 数字签名并按公钥指纹校验，防止密钥替换与伪造签章。
3. **严格字节级与数值证据论断复核**：直接依据随包证据快照（`evidence/<sha256>`）或外部挂载内容寻址账本复核每条研究论断中的数字、引用片段与 CSV 单元格锚点，拒绝模糊语义改写或数值偏差蒙混过关。
4. **标准 JSON 与 SARIF 2.1.0 审计报告**：支持输出机器可读 JSON 与标准 SARIF 2.1.0 静态合规结果，可直接对接 CI/CD 与企业审计流水线。

## 面向系统的标准调用接口

### CLI 调用

```bash
# 运行环境、依赖许可与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 为封存报告 manifest.json 生成 Ed25519 签名
node bin/cli.mjs --tool sign_and_verify_manifest --data /path/to/tenant_data \
  --input '{"action":"sign","manifest_path":"report/manifest.json","key_path":"keys/private.pem"}'

# 离线验真封存报告并输出 SARIF 2.1.0
node bin/cli.mjs --tool verify_sealed_report --data /path/to/tenant_data \
  --input '{"report_dir":"report","public_key_path":"keys/public.pem","format":"sarif"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：本服务专注离线确定性加密封存验证与字节级证据引用复核，不联网抓取网页，也不调用外部大语言模型进行语义审阅。
- **上游核心修复**：
  1. 剥离全部宿主接入、网页抓取与模型审阅模块，彻底解除外部包依赖，实现零第三方依赖纯 Node 22 运行。
  2. 清理 CLI、签名模块与 SARIF 2.1.0 渲染器（`VERIFIER_TOOL`、`schema`、`informationUri`）中的宿主标识残留，确保校验产出零平台泄露。
  3. 全部报告目录、证据账本、密钥与签名文件收口至 `--data` 单租户沙箱，补齐空目录无清单的结构化响应（`NO_SEALED_REPORT_FOUND`）、符号链接逃逸拦截与提示注入标记检测。
