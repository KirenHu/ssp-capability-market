# SSP Enterprise Capability Market — Package & Dependency Audit Engine (`audit_package.mjs`)

Deterministic, zero-execution recursive auditor for evaluating DeepSeek Harness (DSH) official & community packages/skills against SSP's **4 Hard Redlines**:

1. **Redline 1 — Recursive Commercial License Compliance (`redline1_license`)**
   - Recursively resolves **100% of direct + transitive npm dependencies** (`dependencies`, non-optional `peerDependencies`, Linux-applicable `optionalDependencies`, `npx` CLI invocations, vendored `node_modules/`, and bundled non-toolchain `devDependencies` when `dist/` bundles are shipped).
   - Recursively resolves **100% of direct + transitive Python PyPI dependencies** from `requirements*.txt`, `pyproject.toml`, `setup.py`, `setup.cfg`, `Pipfile`, **PEP 723 `# /// script` blocks**, bare Python `import` / `from ... import` statements (mapped to canonical PyPI distributions such as `fitz -> PyMuPDF`, `docx -> python-docx`, `cv2 -> opencv-python`, `PIL -> Pillow`, `win32com -> pywin32`), and `pip install` / `uv pip install` / `uv run --with` / `uvx` commands inside `.py`, `.sh`, and `.md` (`SKILL.md`) files.
   - Evaluates compound SPDX boolean expressions (`(MIT OR Apache-2.0)` vs `(MIT AND GPL-3.0)`), distinguishes `BSL-1.0` (Boost, permissive) from `BUSL-1.1` (Business Source License, blocked), verifies presence and full-text fingerprint of `LICENSE*`/`COPYING*`/`NOTICE*` in the target package (and in **every dependency archive** when `--verify-dep-licenses` is passed), scans source files for copied GPL/AGPL headers, flags `LGPL-*`/`MPL-2.0`/`EPL-*`/`CDDL-*` as `WEAK_COPYLEFT_FLAG`, and hard-blocks `AGPL-*`, `GPL-*`, `SSPL-*`, `BUSL-*`, `CC-BY-NC*`, `CC-BY-SA*`, `Commons Clause`, `UNLICENSED`, missing/unknown licenses, vendored opaque binaries, and telemetry/phone-home SDKs.
   - Maps invoked system CLI binaries (`gs`, `ghostscript`, `pdftotext`, `pdftoppm`, `pdftocairo`, `mutool`, `pandoc`, `soffice`, `libreoffice`, `unoconv`, `wkhtmltopdf`, `ffmpeg`, `tesseract`, `qpdf`, `typst`, `osascript`, `powershell`, etc.) to their exact upstream license & headless Linux compatibility.

2. **Redline 2 — Standalone Business Loop vs DSH/Cordis Host Coupling (`redline2_standalone`)**
   - Detects `@deepseek-ai/dsh*`, `@deepseek-ai/cordis`, `cordis`, `@cordisjs/*` dependencies and imports, `cordis.patch.yml`, `package.json.dsh` blocks, `ctx.*` host runtime hooks, `window.__ModuleLoader__`, and `~/.dsh` / `$DSH_HOME` / `.workbuddy` host state access.
   - Separates `DEEP_HOST_COUPLED` hollow host shells from `THIN_PLUGIN_WRAPPER_WITH_STANDALONE_CODE` and `NONE` (pure standalone capabilities).

3. **Redline 3 — Executable Code Substance vs Prompt-Only / Types-Only Shell (`redline3_substance`)**
   - Counts runtime executable files & non-comment LOC across `.js/.mjs/.cjs/.ts/.py/.sh/.rs/.go` (excluding test files and `.d.ts` type-only declarations).
   - Explicitly detects `PROMPT_ONLY_MARKDOWN`, `SKILL_WRAPPER_PROMPT_ONLY` (thin JS glue registering a pure Markdown `SKILL.md`), `TYPES_ONLY_NO_RUNTIME`, and `EMPTY_OR_CONFIG_ONLY`, plus required external SaaS API keys/endpoints (`externalSaas`).

4. **Redline 4 — Headless Linux `x86_64` + `arm64` Compatibility (`redline4_linux_headless`)**
   - Detects macOS/Windows/GUI-only code, binaries (Mach-O `.dylib`/`.app`, Windows PE `.exe`/`.dll`, single-arch ELF `.so`/`.node` via magic-byte header inspection), AppleScript (`osascript`), Win32 COM (`pywin32`/`win32com`), desktop Office bridges (`docx2pdf`, `xlwings`, `wps`, `soffice`), and GUI frameworks (`electron`, `pyautogui`, `xdotool`).
   - Verifies dual-architecture Linux `x86_64` (`manylinux*x86_64` or `py3-none-any`) **AND** `arm64` (`manylinux*aarch64` or `py3-none-any`) PyPI wheel availability for every resolved Python dependency, and dual-arch `linux-x64` + `linux-arm64` coverage for native Node `optionalDependencies`.

---

## Safety Guarantees

- **Zero untrusted script execution**: Never invokes `npm install` or `pip install`; fetches registry metadata and archives over HTTPS and inspects/extracts passively via `tar` / `unzip` with tar-slip path traversal validation.
- **Credential & secret path isolation**: Hard-blocks reading or scanning `.env*`, `~/.cc-switch/`, `~/.codex/auth.json`, `~/.dsh/sessions/*`, SSH keys, `.npmrc`, `.pypirc`, and `.git/`.
- **Self-contained disk cache**: All cached packuments, PyPI metadata, tarballs, and temporary extraction directories stay inside `audit-tools/.cache/` by default.

---

## CLI Usage

Requires Node.js >= 22:

```bash
AUDIT_TOOL="./pipeline/audit-tools/audit_package.mjs"

# 1. Audit an npm package (downloads packument + tarball from registry.npmjs.org)
node "$AUDIT_TOOL" --npm dsh-plugin-appshot --out report.json

# 2. Audit an npm package AND verify LICENSE/COPYING files inside every transitive dependency tarball/wheel
node "$AUDIT_TOOL" --npm fast-xml-parser --verify-dep-licenses --out finalist_verified.json

# 3. Audit an extracted local directory (monorepo workspace package or skill folder)
node "$AUDIT_TOOL" --dir /path/to/extracted/package --out local_report.json

# 4. Audit a local or HTTPS .tgz tarball
node "$AUDIT_TOOL" --tgz /path/to/package.tgz --out tgz_report.json

# 5. Audit a GitHub repository (supports @subdir and GitHub /tree/<branch>/<subdir> URLs)
node "$AUDIT_TOOL" --git "https://github.com/owner/repo.git@plugins/my-plugin" --out git_report.json

# 6. High-throughput concurrent batch audit (JSONL or JSON array input)
node "$AUDIT_TOOL" --batch candidates.jsonl --concurrency 10 --out batch_results.jsonl
```

### Batch Input Schema (`--batch`)

Accepts either a `.jsonl` file (one JSON object per line) or a `.json` array. Each object can specify an explicit mode (`npm`, `dir`, `tgz`, `git`) or `install_target` (auto-detected):

```jsonl
{"id": "pkg-1", "npm": "fast-xml-parser@5.3.5"}
{"id": "pkg-2", "npm": "@deepseek-ai/dsh-session"}
{"id": "pkg-3", "dir": "/abs/path/to/local/skill"}
{"id": "pkg-4", "install_target": "https://github.com/owner/repo/tree/main/skills/excel"}
```

---

## Output JSON Verdict Structure

Each audit report outputs:
- `verdict.overallPass`: `boolean` (`true` only if all 4 hard gates + Addendum 85-point LLM-native & mock/host-completeness checks pass)
- `verdict.failedRedlines`: array of failed redline codes (`R1_LICENSE`, `R2_HOST_COUPLED`, `R3_NO_STANDALONE_CODE_SUBSTANCE`, `R3_LLM_NATIVE_85PLUS`, `R4_NOT_LINUX_HEADLESS`)
- `verdict.pool`: `"POOL_A_DETERMINISTIC_OOTB" | "POOL_B_EXTERNAL_AUTH" | "INVALID_MOCK_OR_HOST_INCOMPLETE"` (Mandatory Pool A vs Pool B split; rejects local-mock/host-broker-only integrations)
- `verdict.state_model`: `"STATELESS_EPHEMERAL" | "STATEFUL_LOCAL_STORE"` (plus multi-tenant `--data` directory isolation audit)
- `verdict.redline1_license`: `status` (`PASS_PERMISSIVE` | `FLAG_WEAK_COPYLEFT` | `FLAG_MISSING_DEP_LICENSE_FILE` | `FAIL_BLOCKED`), `ownLicense`, `hasOwnLicenseFile`, `ownLicenseFiles`, `blockers`, `weakCopyleftFlags`, `unverifiedDepLicenseFiles`
- `verdict.redline2_standalone`: `status`, `hasDshCordisCoupling`, `couplingClassification`, `poolInvalidReason`, `hostCoupledDeps`, `hostSignals`
- `verdict.redline3_substance`: `status`, `classification`, `executableCodeFiles`, `executableCodeLoc`, `nonHostGlueExecutableLoc`, `skillMarkdownFiles`, `languageBreakdown`, `externalSaas`, `llmSubstitutabilityGate` (automated signals for `R3_LLM_NATIVE_85PLUS`: prompt-only, trivial math/Haversine, local draft/note CRUD, static reference lookup vs real binary/compute engine or live HTTP/SDK I/O)
- `verdict.redline4_linux_headless`: `status`, `blockers` (including zero-local-desktop-Office rule flagging `soffice`/`libreoffice`/`wps`/MS Office), `warnings`, `stateModel`, `statefulMultiTenantIsolationWarning`, `dataIsolation`
- `verdict.naming_and_interface`: `raw_source_id`, `containsHostOrProcessTerms`, `suggested_target_service_id` (clean de-hosted & de-processified capability ID), `packageBinEntries`, `detectedCliOrMcpEntrypoints`
- `details`: full resolved `npmDependencies` tree, `pypiDependencies` tree (with per-package dual-arch `wheelSupport` and `licenseVerification`), `systemBinaries`, `vendoredBinaries`, `copiedCopyleftHeaders`, and `discoveredSeeds`.
