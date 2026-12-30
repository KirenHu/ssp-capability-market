# 企业离线 PII 隐私脱敏与 Office（DOCX/XLSX/PPTX）DLP 防泄露引擎

- **SSP 服务编号**：`ssp-cap-offline-pii-ooxml-dlp`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P0
- **运行环境**：Node.js >= 22（零外部运行时依赖、零桌面 Office/GUI、完全离线运行，已通过真实 Linux `x86_64` 与 `aarch64` 双架构 Docker 无网验证）
- **开源许可**：Apache-2.0（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

## 面向产品的业务能力说明

1. **高精度中文与企业 PII/密钥离线扫描**：内置 GB 11643 中国居民身份证号（省码 + 日历合法性 + ISO 7064 Mod 11-2）、银行卡号（Luhn）、统一社会信用代码（GB 32100 Mod 31）、中国大陆手机号、私钥头、带口令数据库连接串与锚定高熵密钥检测（自动排除 Git SHA-1、UUID 与 lockfile 完整性哈希以杜绝误报），报告仅输出 SHA-256 指纹与打码预览，绝不回显原始明文。
2. **国家秘密标识硬阻断（DLP-001）**：检出 `绝密/机密/秘密★` 等标识时强制硬阻断（`blocked: true`），不可通过行内忽略标记或哈希基线豁免。
3. **Office OOXML 旁路防泄露与 XXE 阻断**：内置纯 Node 有界 ZIP 解压器（防压缩炸弹），支持 DOCX 修订删除痕迹（`w:del`）、文档作者属性（`docProps/core.xml`）、XLSX 隐藏/深度隐藏工作表与公式单元格、PPTX 演讲者备注（`notesSlides`）扫描，并在 XML 解析前对 `<!DOCTYPE` / `<!ENTITY` 执行 XXE 硬阻断（`DLP-XXE`）。
4. **确定性可逆脱敏与 AES-256-GCM 保险箱**：将敏感实体替换为 `<LABEL_N>` 占位符并执行脱敏后二次防残留核验（`verify_post_mask`）；可选使用 256-bit 密钥 + 96-bit 随机 Nonce + AAD 将映射表封装为 AES-256-GCM 密文保险箱，支持密文完整性防篡改校验与单租户 `<dataDir>/restore`（0700/0600 权限且拒绝符号链接）受控还原交付。

## 面向系统的标准调用接口

### 多租户隔离与安全机制

- 所有待扫描文件、纯哈希基线 JSON、脱敏产物及受控还原文件（`<dataDir>/restore/`）严格限制在 `--data <tenant_dir>`（或环境变量 `SSP_DATA_DIR`）沙箱目录内，绝不回退至系统临时目录 `os.tmpdir()`。
- 强制拦截相对路径穿越（`../../etc/passwd`）、越界绝对路径、空字节路径与逃逸符号链接，统一返回 `E_SANDBOX_VIOLATION`。

### CLI 调用

```bash
# 运行环境与租户沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant_data

# 查看全部标准工具
node bin/cli.mjs --list-tools

# 扫描沙箱内 DOCX/XLSX/PPTX 或文本文件
node bin/cli.mjs --tool scan_pii_and_secrets --data /path/to/tenant_data \
  --input '{"file_path":"docs/proposal.docx"}'

# 脱敏并使用 256-bit 密钥封装 AES-256-GCM 保险箱
node bin/cli.mjs --tool mask_and_verify_text --data /path/to/tenant_data \
  --input '{"action":"mask","text":"联系手机 13800138000","vault_key_hex":"0123..."}'

# 脱敏后防残留核验
node bin/cli.mjs --tool mask_and_verify_text --data /path/to/tenant_data \
  --input '{"action":"verify_post_mask","text":"联系手机 <PHONE_1>"}'
```

### Stdio MCP 服务调用

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

## 已知边界与上游修复说明

- **可用边界**：
  - 仅作本地涉敏自检与脱敏初筛辅助，非涉密合规或脱密工具。
  - 纯规则模式不捆绑机器学习 NER 模型；PDF 二进制文件仅对未压缩明文流做初筛，扫描件需先经上游 OCR 提取。
  - 内建有界 ZIP 解压限制（单条目 4 MB、总解压 16 MB、单文件 20 MB），超限或损坏容器将显式报错中止。
- **上游修复**：
  1. 彻底剥离外部宿主适配层与插件注册代码，实现零外部 npm 依赖纯 Node 22 ESM 运行。
  2. 清除常量、基线 schema、保险箱 AAD、报错前缀与交付目录中的历史宿主标识残留。
  3. 禁用 `os.tmpdir()` 默认回退，将受控明文还原目录强制绑定至单租户 `<dataDir>/restore` 并保留 `0700/0600` 权限及 `lstat` 符号链接拒绝机制。
