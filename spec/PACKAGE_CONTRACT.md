# SSP Enterprise Capability Package Standard Contract (v1.0.0)

Every capability delivered to the SSP Enterprise Capability Market MUST conform strictly to this directory layout, runtime contract, isolation contract, licensing contract, and dual-architecture Linux verification contract.

## 1. Platform Independence & Forbidden Leak Policy

Every file inside a delivered SSP package (`manifest.json`, `package.json`, `README.md`, `bin/*`, `src/*`, `licenses/THIRD_PARTY_NOTICES.txt`, `licenses/recursive_deps_manifest.json`, CLI `--help`, MCP tool schemas/descriptions, and generated artifacts) MUST be strictly platform-independent:

- **ZERO forbidden host/process/connector tokens** (case-insensitive): `dsh`, `cordis`, `workbuddy`, `sb-batch-*`, `连接器`.
- **ZERO desktop/GUI/Office dependencies**: no LibreOffice, WPS, Microsoft Office, Electron, AppleScript, macOS Keychain, PowerShell, or X11/Wayland GUI requirements.
- **ZERO hidden host paths**: never read or write `~/.dsh`, `~/.config`, `/tmp` outside explicit sandbox, or `process.cwd()` for tenant state.

## 2. Standard Package Directory Layout

```text
ssp-phase2/packages/<service_id>/
├── manifest.json                         # Conforms strictly to spec/manifest.schema.json
├── package.json                          # ESM package ("type": "module"), zero forbidden terms
├── README.md                             # Product summary, CLI/MCP contract, boundaries & fixes
├── bin/
│   ├── cli.mjs                           # Standard CLI entrypoint (chmod +x)
│   └── mcp.mjs                           # Standard stdio JSON-RPC 2.0 MCP server (chmod +x)
├── src/
│   ├── lib/                              # Shared local copy of sandbox.mjs & mcp_server.mjs (self-contained!)
│   ├── core/                             # De-hosted upstream core business logic
│   └── service.mjs                       # Tool definitions, schema validation, sandbox wiring
├── vendor/
│   ├── node_modules/                     # Offline Linux-compatible npm runtime deps (if any; zero .dylib/.dll/.exe)
│   └── wheels/                           # Offline Linux wheels for Python packages (if any)
│       ├── linux_x86_64/                 # x86_64 manylinux wheels
│       ├── linux_aarch64/                # aarch64 manylinux wheels
│       └── common/                       # py3-none-any pure-Python wheels
├── licenses/
│   ├── LICENSE                           # Package own verbatim permissive license
│   ├── THIRD_PARTY_NOTICES.txt           # Aggregated notices & license map
│   ├── recursive_deps_manifest.json      # Strict JSON array of ALL direct+transitive+bundled deps
│   └── deps/                             # Verbatim LICENSE*/NOTICE* files for every listed component
│       └── <safe-pkg>@<version>-LICENSE
├── tests/
│   └── run_tests.mjs                     # Standalone test suite (including dirty-data boundary cases)
└── test_results/
    ├── linux_amd64.json                  # Real Docker linux/amd64 (--network=none) execution receipt
    └── linux_arm64.json                  # Real Docker linux/arm64 (--network=none) execution receipt
```

> **Self-Containment Rule**: Every package MUST be runnable standalone when extracted from `ssp-phase2/dist/<service_id>.tar.gz` and mounted read-only into an offline Linux container (`--network=none`). Therefore, each package bundles its own copies of `sandbox.mjs` and `mcp_server.mjs` inside `src/lib/` (synced from `ssp-phase2/harness/`) and never imports relative paths outside its own package directory.

## 3. CLI Contract (`bin/cli.mjs`)

Every package CLI MUST support:

1. `node bin/cli.mjs --help`: Prints concise tool list and usage (exit 0).
2. `node bin/cli.mjs --self-check --data <dir>`:
   - Verifies runtime version (`node >= 22`, plus `python3` if `node_and_python`), readable package manifest, license manifest integrity, and writable sandbox `--data <dir>`.
   - Writes and removes a tiny probe file inside `<dir>` to verify real tenant writability.
   - Prints a single JSON object `{ ok: true, service_id, version, arch, node_version, data_dir, checks: [...] }` to `stdout` and exits `0`.
3. `node bin/cli.mjs --list-tools`:
   - Prints JSON array of exposed tools (`[{ name, description, inputSchema }]`) and exits `0`.
4. `node bin/cli.mjs --tool <tool_name> --data <dir> [--input '<json>' | --input-file <path-in-data>]`:
   - Executes `<tool_name>` strictly within `--data <dir>`.
   - Prints structured JSON result to `stdout` and exits `0` on success; prints structured JSON error to `stderr` and exits non-zero on failure (including path traversal rejection!).
5. Path traversal rejection:
   - Any path argument resolving outside `--data <dir>` (e.g., `../../etc/passwd`, `/etc/passwd`, null bytes `\0`, or a symlink inside `--data` pointing outside `--data`) MUST be rejected with error code `E_SANDBOX_VIOLATION` and non-zero exit code.

## 4. MCP Server Contract (`bin/mcp.mjs`)

Every package MCP server runs over standard `stdio` using newline-delimited JSON-RPC 2.0 (also supporting Content-Length framed LSP-style headers if received) via `harness/mcp_server.mjs`:

- Accepts `--data <dir>` CLI flag or `SSP_DATA_DIR` environment variable (required).
- Implements:
  - `initialize` (returns `protocolVersion`, `capabilities: { tools: {} }`, `serverInfo: { name: service_id, version }`)
  - `notifications/initialized` (no response required)
  - `ping` (returns `{}`)
  - `tools/list` (returns `{ tools: [{ name, description, inputSchema }] }`)
  - `tools/call` (executes requested tool with sandbox context bound to `--data <dir>`, returning `{ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }`; catches sandbox/input errors and returns `{ content: [...], isError: true }` cleanly without crashing the server)

## 5. Multi-Tenant Sandbox & Prompt-Injection Guard (`harness/sandbox.mjs`)

- Every relative path passed to a tool is resolved relative to `<dataDir>`.
- Absolute paths are rejected UNLESS they resolve strictly inside `realpath(<dataDir>)` after resolving all existing parent symlinks.
- Any `..` escape, null byte (`\0`), or symlink pointing outside `<dataDir>` throws `SandboxError` (`code: "E_SANDBOX_VIOLATION"`).
- Untrusted external/document strings (e.g., XML invoice seller/buyer/item fields, CSV text, third-party payloads) are inspected by `sanitizeUntrustedText` / `wrapUntrustedData`:
  - Strips C0 control chars (except `\t`, `\n`, `\r`) and null bytes.
  - Detects prompt-injection patterns (role overrides, system prompt hijacks, tool-call spoofing, delimiter breakouts) and emits explicit `prompt_injection_flags` metadata while keeping deterministic business parsing intact.

## 6. Offline Dependency Vendoring & Recursive License Compliance (`harness/vendor_deps.mjs`)

- Allowed permissive SPDX licenses only: `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `CC0-1.0`, `Unlicense`, `BlueOak-1.0.0`, `Zlib`, `PSF-2.0`, `Python-2.0`, `WTFPL`, `Artistic-2.0`, `MPL-2.0` (only when explicitly verified file-level weak-copyleft compliant — default strict allowlist is pure permissive; any GPL/AGPL/LGPL/SSPL/Proprietary/UNKNOWN fails immediately).
- Zero unverified dependencies (`"待核"` or `unverified_count > 0` is a hard build failure).
- Zero macOS/Windows native binaries (`.dylib`, `.dll`, `.exe`, `.node` built for `darwin`/`win32`) inside `vendor/`.
- `licenses/recursive_deps_manifest.json` MUST be a JSON array where EVERY element has exact fields:
  ```json
  {
    "service_id": "ssp-cap-...",
    "service_name": "...",
    "ecosystem": "npm | PyPI | bundled",
    "pkg": "component-name",
    "version": "1.2.3",
    "spdx": "Apache-2.0",
    "license_rel_path": "licenses/deps/component-name@1.2.3-LICENSE",
    "status": "GREEN_PERMISSIVE"
  }
  ```
- Every `license_rel_path` MUST exist as a non-empty file inside the package directory.

## 7. Real Dual-Arch Offline Linux Verification (`harness/docker_dual_arch_test.mjs`)

Every package MUST pass `docker_dual_arch_test.mjs --pkg-dir <path>` on BOTH real Docker containers:

- `ssp-linux-runner:amd64` (`--platform linux/amd64`, `uname -m === "x86_64"`, `--network=none`)
- `ssp-linux-runner:arm64` (`--platform linux/arm64`, `uname -m === "aarch64"`, `--network=none`)

Each container mounts `<pkg-dir>` read-only (`:ro`) at `/pkg`, creates a fresh isolated writable `/tmp/data`, installs offline Python wheels into `/tmp/venv` via `pip install --no-index --find-links ...` if `vendor/wheels/` has wheels, and verifies:

1. Host-leak & contract static check (manifest schema, license files on disk, zero forbidden tokens, zero `.dylib`/`.dll`/`.exe`).
2. `node /pkg/bin/cli.mjs --self-check --data /tmp/data` exits `0` with `ok: true`.
3. CLI `--list-tools` + real tool execution against `/tmp/data`.
4. MCP stdio JSON-RPC handshake (`initialize` -> `notifications/initialized` -> `tools/list` -> `tools/call`).
5. Path traversal rejection test (`../../etc/passwd` + `/etc/passwd` rejected with non-zero exit / `isError: true`).
6. Package test suite `node /pkg/tests/run_tests.mjs --data /tmp/data` (including service-specific dirty-data boundary tests) exits `0`.

Receipts are written to `test_results/linux_amd64.json` and `test_results/linux_arm64.json`.
