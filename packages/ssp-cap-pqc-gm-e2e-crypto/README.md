# 后量子（ML-KEM/ML-DSA）与国密（SM2/SM3/SM4）混合端到端加密协议库 (`ssp-cap-pqc-gm-e2e-crypto`)

## 1. 产品说明（Product Interface）

- **能力定位**：后量子（ML-KEM/ML-DSA）与国密（SM2/SM3/SM4）混合端到端加密协议库（离线零宿主依赖标准能力包，支持 Linux x86_64 与 ARM64 双架构离线运行），提供 pqc_gm_keygen、pqc_gm_encrypt_envelope、pqc_gm_decrypt_envelope 等确定性工具接口。
- **业务域**：`SECURITY_SAST_SBOM_CRYPTO` ｜ **优先级**：`P1` ｜ **状态模型**：`STATELESS`
- **适用边界**：适用于在单租户 --data 沙箱内通过 CLI 或标准 stdio MCP 协议执行的离线确定性任务（状态模型：STATELESS，运行栈：node_and_python）。所有输入输出路径须位于 --data 内，不依赖宿主网络、桌面环境或办公套件。
- **已知限制**：
- Pure-Python elliptic-curve scalar multiplication in `sm2.py` is not constant-time against local microarchitectural timing attackers (acceptable for offline batch/envelope workflows; document in manifest).

### 暴露能力清单

| 工具名称 | 功能说明 |
| --- | --- |
| `pqc_gm_keygen` | Generate offline keypairs for supported SIP cryptographic suites: post-quantum ML-KEM-1024 / ML-DSA-87 (NIST FIPS 203/204) or Chinese commercial cryptography SM2, returning PEM/hex public & private key material. |
| `pqc_gm_encrypt_envelope` | Encrypt and authenticate a payload (inline base64 or file inside --data) into a hybrid post-quantum + SM2/SM3/SM4/AES-GCM SIP protocol envelope using recipient public key and optional Argon2id PSK binding. |
| `pqc_gm_decrypt_envelope` | Verify authenticity/MAC and decrypt a SIP hybrid PQC/GM protocol envelope using recipient private key (and PSK if bound), writing output strictly inside --data or returning base64. |

## 2. 系统接口（System Interface）

### 运行环境与依赖
- **运行栈**：`node_and_python`（Node.js >= `22.0.0`，Python >= `3.11.0`）
- **目标架构**：Linux `x86_64` 与 `aarch64` 双架构离线运行（`--network=none`）
- **离线依赖包**：`vendor_node_modules=false`，`vendor_python_wheels=true`
- **开源许可**：`Apache-2.0`（所有直接与传递依赖均为 `GREEN_PERMISSIVE`，零未核验项，详见 `licenses/THIRD_PARTY_NOTICES.txt` 与 `licenses/recursive_deps_manifest.json`）

### 标准 CLI 调用
```bash
# 环境与沙箱自检
node bin/cli.mjs --self-check --data /path/to/tenant-data

# 查看能力清单与工具声明
node bin/cli.mjs --manifest
node bin/cli.mjs --list-tools

# 执行单个工具（支持 --tool 或 call 子命令，以及 @rel_file JSON 输入）
node bin/cli.mjs --tool pqc_gm_keygen --data /path/to/tenant-data --input '{}'
node bin/cli.mjs call pqc_gm_keygen --data /path/to/tenant-data --input '{}'
```

### 标准 MCP Stdio 服务
```bash
node bin/mcp.mjs --data /path/to/tenant-data
```
支持 JSON-RPC 2.0 协议方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。

### 多租户安全隔离与上游缺陷修复
- **隔离机制**：无状态确定性计算服务，所有读写路径与持久化目录严格隔离在单租户 --data <dir> 沙箱目录内，强制拦截路径穿越、符号链接逃逸与非信任文本提示注入。 Node wrapper resolves all input/output/key/envelope paths strictly inside `--data` via `sandbox.resolveInDataDir(dataDir, p)` before invoking vendored `.venv/bin/python3` with `PYTHONPATH=<pkg>/src`.
- **已落地的上游安全与逻辑修复**：
- Strip `lib/index.mjs`, `lib/confirm-1024.mjs`, `host-plugin.patch.yml`, `docs/`, `README.md`, `package.json`, `.extracted_ok`.
- CRITICAL MISSING DEPENDENCY DISCOVERY: `src/sip_protocol/crypto/argon2.py:L7` imports `from argon2 import low_level` (imported unconditionally by `src/sip_protocol/protocol/handshake.py:L25`), which was missed by Phase-1 audit! MUST vendor `argon2-cffi@25.1.0` (MIT, `py3-none-any`) AND `argon2-cffi-bindings@26.2.0` (MIT, `manylinux_dual_arch`) alongside `cryptography@51.0.1` (Apache-2.0, `manylinux_dual_arch`), `cffi@2.1.1` (MIT-0, `manylinux_dual_arch`), and `pycparser@3.12` (BSD-3-Clause, `py3-none-any`).
- HIGH SECURITY FIX #1 in `src/sip_protocol/crypto/sm2_ciphertext.py:L411`: replace non-constant-time `expect != c3` MAC/hash verification with `not hmac.compare_digest(expect, c3)` to eliminate timing side-channel.
- HIGH SECURITY FIX #2 in `src/sip_protocol/crypto/argon2.py:L10,L27-28`: when `salt is None`, generate 16 random bytes via `os.urandom(16)` (NEVER fall back to hardcoded `FIXED_SALT = b'SIPProtocolTestSalt'`) unless caller explicitly supplies a salt for verification.
- HIGH SANDBOX & ANTI-LEAK FIX in `src/sip_protocol/protocol/packer.py:L54` & `unpacker.py:L45,L185`: (1) scrub `upstream host tool` mentions from docstrings; (2) enforce `--base-dir` (`--data`) containment with symlink rejection on `unpacker.py:L185` `output_path` and `packer.py` input paths.
- [CRITICAL] src/sip_protocol/crypto/argon2.py:L7 & protocol/handshake.py:L25: CONFIRMED MISSING DEPENDENCY IN PHASE-1 AUDIT: `handshake.py` unconditionally imports `argon2.low_level` (`argon2-cffi` + `argon2-cffi-bindings`), which was absent from the Phase-1 PyPI wheel list. Must vendor both wheels or import crashes immediately.
- [HIGH] src/sip_protocol/crypto/sm2_ciphertext.py:L411 & crypto/argon2.py:L10: `sm2_ciphertext.py:L411` uses non-constant-time `expect != c3` instead of `hmac.compare_digest`; `argon2.py:L10` falls back to hardcoded `FIXED_SALT = b'SIPProtocolTestSalt'` when `salt=None`.
- [HIGH] src/sip_protocol/protocol/unpacker.py:L185 & packer.py:L54: `unpacker.py:L185` lacks base-dir sandbox containment on `output_path`; `packer.py:L54` & `unpacker.py:L45` docstrings mention `upstream host tool`.
