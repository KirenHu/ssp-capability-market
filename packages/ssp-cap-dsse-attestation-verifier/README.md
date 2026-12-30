# 软件供应链制品签名与证明核验引擎 (`ssp-cap-dsse-attestation-verifier`)

## 1. 产品说明（Product Interface）

- **能力定位**：软件供应链制品签名与证明核验引擎（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 verify_dsse_attestation_bundle、verify_dsse_attestation_inline 等确定性工具接口。
- **业务域**：`SECURITY_SAST_SBOM_CRYPTO` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_only）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- 本引擎严格以离线确定性方式运行，不主动访问外部互联网或调用宿主 GUI/Office 组件。

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `verify_dsse_attestation_bundle` | Offline-verify a DSSE software supply-chain attestation bundle (manifest, target artifact digest, Ed25519/RSA/ECDSA signatures, signer quorum threshold, predicate allowlist, and JSON-Pointer claim assertions) inside --data. |
| `verify_dsse_attestation_inline` | Offline-verify inline DSSE envelopes, subject artifact digest, pinned envelope SHA-256 hashes, public keys, and policy quorum in memory without writing to disk. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_only`（Node.js >= `22.0.0`）
- **目标架构**：Linux `x86_64` 与 `aarch64` 双架构离线运行（`--network=none`）
- **离线依赖包**：`vendor_node_modules=false`，`vendor_python_wheels=false`
- **开源许可**：`MIT`（所有直接与传递依赖均为 `GREEN_PERMISSIVE`，零未核验项，详见 `licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 标准 CLI 调用
```bash
# 环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant-data

# 查看能力清单与工具声明
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 执行单个工具（支持 --tool 或 call 子命令，以及 @rel_file JSON 输入）
node bin/cli.mjs --tool verify_dsse_attestation_bundle --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call verify_dsse_attestation_bundle --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Pin `workspaceRoot` strictly to `--data`; validate all input paths and optional `artifactDir` via `sandbox.resolveInDataDir(dataDir, p)` with `lstat`/`realpath` symlink rejection.
- **已落地的上游安全与逻辑修复**：
- Strip `index.js`, `mcp-server.mjs`, `bin/`, `scripts/` (10-line CI script `validate-plugin-ci.py` — service is 100% pure Node.js!), `test/`, `.codex-plugin/`, `.github/`, `.mcp.json`, `.gitignore`, `host-plugin.patch.yml`, `package.json`, `README*.md`, `SECURITY.md`.
- CRITICAL SECURITY FIX #1 (Cryptographic Quorum Bypass) in `lib/attestation-proof.mjs:L56-66`: `verifiedSigners` currently collects valid signers from EVERY attestation regardless of whether that attestation passed `subjectMatch`, `predicateAllowed`, and `claims`! Thus Signer K1 signing an unrelated artifact + Signer K2 signing the target artifact falsely satisfies `threshold: 2`. Patch so a signer is added to `verifiedSigners` ONLY when the attestation itself passes signature AND subjectMatch AND predicateAllowed AND all claim assertions!
- CRITICAL BUG FIX #2 (Unhandled TypeError on Missing Claim Pointer) in `lib/attestation-proof.mjs:L59`: when `jsonPointer(statement, c.pointer)` returns `undefined`, `stable(undefined)` returns `undefined`, causing `createHash('sha256').update(undefined)` to throw an uncaught `TypeError` instead of returning `{ matched: false }`. Patch to treat `undefined` pointer target as `{ matched: false, reason: 'pointer_not_found' }`.
- HIGH SECURITY FIX #3 (Inline Envelope Hash Pinning & Artifact Symlink Escape) in `lib/attestation-proof.mjs:L75-77,L82-88`: (a) in `verifyAttestationInline`, verify `sha256(envelopeBytes[i]) === manifestAttestation.sha256` whenever `a.sha256` is present; (b) in artifact writing (`L75-77`), `lstat` + `realpath` check `artifactDir` after `mkdir` so a pre-existing symlink inside `workspaceRoot` cannot escape `--data`.
- [CRITICAL] lib/attestation-proof.mjs:L56-66: CONFIRMED CRYPTOGRAPHIC QUORUM BYPASS BUG: `verifiedSigners` accumulates valid signatures across all attestations even when an attestation fails `subjectMatch`, `predicateAllowed`, or `claims`, enabling a mismatched-subject attestation to satisfy multi-signer `threshold`.
- [HIGH] lib/attestation-proof.mjs:L59: CONFIRMED CRASH BUG: Missing claim JSON Pointer yields `undefined`, causing `stable(undefined)` -> `createHash('sha256').update(undefined)` to throw unhandled `TypeError`.
- [HIGH] lib/attestation-proof.mjs:L75-77,L82-88: `verifyAttestationInline` skips verifying `sha256(envelopeBytes)` against manifest `a.sha256`, and `artifactDir` lacks post-mkdir symlink/realpath containment check.
