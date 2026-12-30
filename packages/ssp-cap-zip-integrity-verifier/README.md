# 压缩包完整性与哈希核验引擎

## 产品能力说明

- **SSP 服务编号**：`ssp-cap-zip-integrity-verifier`
- **能力池 / 优先级**：A 池（开箱即用确定性计算）/ P1
- **企业领域**：`ENTERPRISE_CONNECTOR_WORKFLOW_UTIL`
- **状态模型**：`STATELESS`
- **运行环境**：Node.js >= 22（完全离线、零桌面 GUI/Office、已通过 Linux `x86_64` 与 `aarch64` 双架构无网容器验证）
- **开源许可**：MIT（详见 `licenses/LICENSE`、`licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 核心能力摘要

零依赖 ZIP/ZIP64 压缩包完整性与哈希核验引擎，不落盘解压直接验证中央目录结构、逐条目 DEFLATE 解压与 CRC-32、Zip-Slip 越界路径、GBK/UTF-8 文件名编码风险及源目录 SHA-256/MD5 比对。

### 可用边界

适用于标准无加密 ZIP 与 ZIP64 归档包的完整性与内容一致性审计；加密 ZIP 条目（ZipCrypto / AES）将显式拒绝并记录告警。

### 已知局限

- 不支持加密 ZIP 条目（flags & 1），遇到加密条目会显式报错。
- 默认单条目解压上限 64 MiB、整包累计解压上限 256 MiB（可通过 max_total_bytes 调整，防 ZIP 炸弹 OOM）。

### 上游缺陷修复与安全加固

1. 修复 readEntryData 盲信中央目录 entry.uncompSize 导致 ZIP 炸弹 OOM 风险，新增单条目与整包累计解压字节硬上限并在 inflateRawSync 中强制约束 maxOutputLength。
2. 移除用户主目录 ~ 路径展开并严格限定 zip_path 与 source_dir 在 --data 沙箱内，清除源码注释中的外部标识。

---

## 系统接口说明

### 暴露工具列表

- `zip_verify_integrity`：Verify ZIP/ZIP64 central directory integrity, per-entry DEFLATE decompression & CRC-32 checksums, unsafe path entries (zip-slip), GBK/UTF-8 filename encoding risks, and optional SHA-256/MD5 comparison against a source directory.
- `zip_list_entries`：List all entries in a ZIP/ZIP64 archive directly from its central directory (method, compressed/uncompressed sizes, CRC-32, filename encoding) without extracting files to disk.

### 多租户隔离与安全契约

- 无状态只读归档校验服务，所有压缩包与源目录路径均严格限定于 --data 沙箱，绝不解压任何成员到磁盘。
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
node bin/cli.mjs --tool zip_verify_integrity --data /path/to/tenant_data --input '{}'
```

### Stdio MCP 服务接口

```bash
node bin/mcp.mjs --data /path/to/tenant_data
```

支持标准 JSON-RPC 2.0 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
