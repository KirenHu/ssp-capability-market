// Deep Static Code, Binary, Python/Shell/Markdown Dependency, Host-Coupling & 4-Redline Scanner
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  isForbiddenPath,
  PYTHON_STDLIB_MODULES,
  PYTHON_IMPORT_TO_PYPI,
  KNOWN_SYSTEM_BINARIES,
  KNOWN_PACKAGE_TRAPS,
  TELEMETRY_SDK_NAMES,
  EXTERNAL_AUTH_SDK_PACKAGES,
  STATEFUL_STORE_PACKAGES,
  DETERMINISTIC_FILE_OR_COMPUTE_PACKAGES
} from './constants.mjs';
import { extractDepsFromToml, extractAssignedStringArrays, normalizePyPIName } from './semver.mjs';
import { classifyNpmLicense, fingerprintLicenseText, isLicenseFileName } from './license.mjs';

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx',
  '.py', '.sh', '.bash', '.zsh', '.rs', '.go', '.c', '.cpp', '.cc', '.h', '.hpp',
  '.swift', '.m', '.mm', '.cs', '.java', '.lua'
]);

const DOC_OR_CONFIG_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.json', '.yaml', '.yml', '.toml', '.cfg', '.ini'
]);

const BINARY_OR_NATIVE_EXTENSIONS = new Set([
  '.dylib', '.dll', '.exe', '.msi', '.so', '.node', '.wasm', '.scpt', '.applescript', '.bat', '.ps1'
]);

function inspectMagicBytes(buf, ext, relPath) {
  if (!buf || buf.length < 4) return null;
  const u32be = buf.readUInt32BE(0);
  const u32le = buf.readUInt32LE(0);

  // ELF: 0x7F 'E' 'L' 'F'
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    let arch = 'unknown';
    if (buf.length >= 20) {
      const isLE = buf[5] === 1;
      const eMachine = isLE ? buf.readUInt16LE(18) : buf.readUInt16BE(18);
      if (eMachine === 0x3e) arch = 'x86_64';
      else if (eMachine === 0xb7) arch = 'arm64';
      else if (eMachine === 0x03) arch = 'x86_32';
      else if (eMachine === 0x28) arch = 'arm32';
      else arch = `e_machine_0x${eMachine.toString(16)}`;
    }
    return { format: 'ELF', platform: 'linux', arch, file: relPath };
  }

  // Mach-O 64-bit / 32-bit
  if (
    u32be === 0xfeedfacf ||
    u32le === 0xfeedfacf ||
    u32be === 0xfeedface ||
    u32le === 0xfeedface
  ) {
    return { format: 'Mach-O', platform: 'darwin', arch: 'macos_native', file: relPath };
  }
  // Mach-O Universal Fat Binary (0xCAFEBABE, guard against Java .class where minor/major >= 44)
  if (u32be === 0xcafebabe && ext !== '.class' && buf.length >= 8) {
    const nfatArch = buf.readUInt32BE(4);
    if (nfatArch >= 1 && nfatArch <= 10) {
      return { format: 'Mach-O-Universal', platform: 'darwin', arch: 'universal', file: relPath };
    }
  }

  // Windows PE ('MZ')
  if (
    buf[0] === 0x4d &&
    buf[1] === 0x5a &&
    (ext === '.exe' || ext === '.dll' || ext === '.node' || ext === '.pyd' || ext === '')
  ) {
    // Check 'PE\0\0' signature offset at 0x3C
    if (buf.length >= 0x40) {
      const peOffset = buf.readUInt32LE(0x3c);
      if (peOffset > 0 && peOffset + 4 <= buf.length) {
        if (buf[peOffset] === 0x50 && buf[peOffset + 1] === 0x45 && buf[peOffset + 2] === 0 && buf[peOffset + 3] === 0) {
          return { format: 'PE', platform: 'win32', arch: 'windows_native', file: relPath };
        }
      } else if (ext === '.exe' || ext === '.dll') {
        return { format: 'PE', platform: 'win32', arch: 'windows_native', file: relPath };
      }
    }
  }

  return null;
}

function isLikelyTextBuffer(buf) {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return false; // NUL byte -> binary
  }
  return true;
}

function countLoc(text, ext) {
  const lines = text.split(/\r?\n/);
  let nonBlank = 0;
  let codeLines = 0;
  const isPyOrSh = ext === '.py' || ext === '.sh' || ext === '.bash' || ext === '.zsh';
  let inBlockComment = false;

  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    nonBlank++;
    if (isPyOrSh) {
      if (t.startsWith('#')) continue;
      codeLines++;
    } else {
      if (inBlockComment) {
        if (t.includes('*/')) inBlockComment = false;
        continue;
      }
      if (t.startsWith('//')) continue;
      if (t.startsWith('/*')) {
        if (!t.includes('*/')) inBlockComment = true;
        continue;
      }
      codeLines++;
    }
  }
  return { totalLines: lines.length, nonBlankLines: nonBlank, codeLines };
}

// Extract PEP 723 `# /// script ... # ///` blocks from Python text or Markdown fenced code blocks
function extractPep723Deps(text) {
  const found = [];
  const regex = /^[ \t]*#[ \t]*\/\/\/[ \t]*script[ \t]*\r?\n([\s\S]*?)^[ \t]*#[ \t]*\/\/\/[ \t]*$/gm;
  for (const m of text.matchAll(regex)) {
    const body = m[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^[ \t]*#[ \t]?/, ''))
      .join('\n');
    const deps = extractDepsFromToml(body);
    found.push(...deps);
  }
  return found;
}

// Parse requirements*.txt content into package specs
function parseRequirementsTxt(text) {
  const specs = [];
  // Join line continuations
  const joined = text.replace(/\\\r?\n/g, ' ');
  for (const rawLine of joined.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue; // skip -r, --index-url, -e, etc.
    specs.push(line);
  }
  return specs;
}

// Extract install_requires from setup.py or setup.cfg (quote-aware so `pkg[extra]` never truncates!)
function extractSetupPyDeps(text, fileName) {
  const specs = [];
  if (fileName.endsWith('setup.cfg')) {
    const m = text.match(/(?:^|\r?\n)[ \t]*install_requires[ \t]*=[ \t]*([^\r\n]*(?:\r?\n[ \t]+[^\r\n]+)*)/);
    if (m) {
      for (const line of m[1].split(/\r?\n/)) {
        const t = line.replace(/\s+#.*$/, '').trim();
        if (t && !t.startsWith('#')) specs.push(t);
      }
    }
    return specs;
  }
  specs.push(...extractAssignedStringArrays(text, /\binstall_requires\s*=\s*\[/g));
  return specs;
}

// Extract Python bare imports from Python code (stripping comments & docstrings safely)
function extractPythonImports(pyText, localPythonModules) {
  const imports = new Set();
  // Also catch `python -c "import fitz; ..."` or normal .py lines
  const lines = pyText.split(/\r?\n/);
  let inTripleSingle = false;
  let inTripleDouble = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    // Toggle naive multiline docstrings
    const tripleDoubleCount = (rawLine.match(/(?<!\\)"""/g) || []).length;
    const tripleSingleCount = (rawLine.match(/(?<!\\)'''/g) || []).length;
    const wasInDoc = inTripleDouble || inTripleSingle;
    if (!inTripleSingle && tripleDoubleCount % 2 === 1) inTripleDouble = !inTripleDouble;
    if (!inTripleDouble && tripleSingleCount % 2 === 1) inTripleSingle = !inTripleSingle;
    if (wasInDoc || trimmed.startsWith('"""') || trimmed.startsWith("'''")) continue;
    if (!trimmed || trimmed.startsWith('#')) continue;

    const codePart = rawLine.replace(/#.*$/, '');
    // Handle semicolon-separated statements on a single line: `import os; import fitz`
    for (const stmt of codePart.split(';')) {
      const s = stmt.trim();
      let m = s.match(/^import\s+(.+)$/);
      if (m) {
        const clause = m[1];
        for (const piece of clause.split(',')) {
          const mod = piece.trim().split(/\s+as\s+/)[0].trim();
          const top = mod.split('.')[0];
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(top)) {
            imports.add(top);
          }
        }
        continue;
      }
      m = s.match(/^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+/);
      if (m) {
        const top = m[1].split('.')[0];
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(top)) {
          imports.add(top);
        }
        continue;
      }
    }

    // Dynamic imports: importlib.import_module('fitz') or __import__('fitz')
    for (const dm of codePart.matchAll(/(?:import_module|__import__)\(\s*['"]([A-Za-z_][A-Za-z0-9_.]*)['"]\s*\)/g)) {
      const top = dm[1].split('.')[0];
      imports.add(top);
    }
  }

  const externalPkgs = [];
  for (const top of imports) {
    if (PYTHON_STDLIB_MODULES.has(top)) continue;
    if (localPythonModules.has(top)) continue;
    // Ignore obvious placeholder dummy names in docs
    if (['foo', 'bar', 'baz', 'your_module', 'my_module', 'example', 'module_name'].includes(top.toLowerCase())) {
      continue;
    }
    const mapped = PYTHON_IMPORT_TO_PYPI[top] || top;
    externalPkgs.push({ importName: top, pypiName: mapped });
  }
  return externalPkgs;
}

// Extract CLI package installs: `pip install ...`, `uv pip install ...`, `uv run --with ...`, `uvx ...`, `pipx run ...`, `npx ...`
function extractCliPackageCommands(text) {
  const pipSpecs = [];
  const npxSpecs = [];

  // 1. pip install / pip3 install / python -m pip install / uv pip install
  const pipRegex = /(?:^|[|;&\n`$(])\s*(?:sudo\s+)?(?:(?:python3?|py)\s+-m\s+pip|uv\s+pip|pip3?)\s+install\s+([^\n|;&`)]+)/g;
  for (const m of text.matchAll(pipRegex)) {
    const argsStr = m[1].replace(/\\\r?\n/g, ' ').trim();
    const tokens = tokenizeShellArgs(argsStr);
    let skipNext = false;
    for (let i = 0; i < tokens.length; i++) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      const tok = tokens[i];
      if (['-r', '--requirement', '-c', '--constraint', '-i', '--index-url', '--extra-index-url', '-f', '--find-links', '-t', '--target', '--prefix'].includes(tok)) {
        skipNext = true;
        continue;
      }
      if (tok.startsWith('-')) continue;
      if (tok === '.' || tok.startsWith('./') || tok.startsWith('../') || tok.startsWith('/') || tok.endsWith('.whl') || tok.endsWith('.tar.gz')) {
        continue;
      }
      if (/^[A-Za-z0-9_.-]+(?:\[[^\]]+\])?(?:[><=!~]=?[0-9A-Za-z.*+-]+)?$/.test(tok)) {
        pipSpecs.push(tok);
      }
    }
  }

  // 2. uv run --with <pkg> / uv tool run <pkg> / uvx <pkg> / pipx run <pkg>
  for (const m of text.matchAll(/\buv\s+run\b([^\n|;&`)]+)/g)) {
    const tokens = tokenizeShellArgs(m[1]);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === '--with' && tokens[i + 1]) {
        for (const sub of tokens[i + 1].split(',')) {
          if (/^[A-Za-z0-9_.-]+/.test(sub.trim())) pipSpecs.push(sub.trim());
        }
        i++;
      } else if (tokens[i].startsWith('--with=')) {
        for (const sub of tokens[i].slice(7).split(',')) {
          if (/^[A-Za-z0-9_.-]+/.test(sub.trim())) pipSpecs.push(sub.trim());
        }
      }
    }
  }
  for (const m of text.matchAll(/(?:^|[|;&\n`$(])\s*(?:uvx|pipx\s+run)\s+([^\n|;&`)]+)/g)) {
    const tokens = tokenizeShellArgs(m[1]);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '--from' && tokens[i + 1]) {
        pipSpecs.push(tokens[i + 1]);
        break;
      }
      if (tok.startsWith('-')) continue;
      if (/^[A-Za-z0-9_.-]+/.test(tok)) {
        pipSpecs.push(tok);
        break;
      }
    }
  }

  // 3. npx / bunx / pnpm dlx / npm exec
  const npxRegex = /(?:^|[|;&\n`$(])\s*(?:npx|bunx|pnpm\s+dlx|npm\s+exec)\s+([^\n|;&`)]+)/g;
  for (const m of text.matchAll(npxRegex)) {
    const tokens = tokenizeShellArgs(m[1]);
    let skipNext = false;
    for (let i = 0; i < tokens.length; i++) {
      if (skipNext) {
        skipNext = false;
        continue;
      }
      const tok = tokens[i];
      if (tok === '-p' || tok === '--package') {
        if (tokens[i + 1]) {
          npxSpecs.push(tokens[i + 1]);
          skipNext = true;
        }
        continue;
      }
      if (tok.startsWith('--package=')) {
        npxSpecs.push(tok.slice('--package='.length));
        continue;
      }
      if (tok === '-c' || tok === '--call') break;
      if (tok.startsWith('-')) continue;
      // Ignore build tools commonly seen in package.json scripts or docs like esbuild/tsc/vitest
      if (['tsc', 'esbuild', 'vitest', 'jest', 'eslint', 'prettier', 'tsup', 'vite'].includes(tok)) break;
      if (/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[^\s]+)?$/i.test(tok)) {
        npxSpecs.push(tok);
      }
      break;
    }
  }

  return { pipSpecs, npxSpecs };
}

function tokenizeShellArgs(str) {
  const out = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  for (const m of str.matchAll(re)) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

// Detect invoked system CLI binaries with strict context rules to prevent false positives
function detectSystemBinaryCalls(text, ext, relPath) {
  const hits = [];
  const isShell = ext === '.sh' || ext === '.bash' || ext === '.zsh';
  const isPython = ext === '.py';
  const isJsTs = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'].includes(ext);

  for (const [binName, meta] of Object.entries(KNOWN_SYSTEM_BINARIES)) {
    const escaped = binName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let matchedSnippet = null;

    if (isPython) {
      // Match subprocess / os.system / os.popen / shutil.which / create_subprocess*
      const pyExecArrayRe = new RegExp(
        `(?:subprocess\\.[A-Za-z_]+|Popen|create_subprocess_exec|which)\\s*\\([\\s\\S]{0,120}?['"](?:\\/[A-Za-z0-9_./-]*\\/)?${escaped}['"]`,
        'm'
      );
      const pyShellStrRe = new RegExp(
        `(?:os\\.system|os\\.popen|subprocess\\.[A-Za-z_]+|create_subprocess_shell)\\s*\\(\\s*f?['"](?:[^'"]*?(?:^|[|;&]|&&|\\|\\|)\\s*)?(?:\\/usr\\/(?:local\\/)?bin\\/)?${escaped}(?:\\s+['"-]|\\s+[^'"]+|['"])`,
        'm'
      );
      const m = text.match(pyExecArrayRe) || text.match(pyShellStrRe);
      if (m) matchedSnippet = m[0].slice(0, 120).replace(/\s+/g, ' ');
    } else if (isJsTs) {
      const jsExecRe = new RegExp(
        `(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|execaSync)\\s*\\(\\s*['"\`](?:\\/[A-Za-z0-9_./-]*\\/)?${escaped}(?:['"\`]|\\s+[^'"\`]*)`,
        'm'
      );
      const m = text.match(jsExecRe);
      if (m) matchedSnippet = m[0].slice(0, 120).replace(/\s+/g, ' ');
    } else if (isShell) {
      // Strip comment lines first
      const nonComment = text
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('#'))
        .join('\n');
      const cmdPosRe =
        meta.contextMode === 'strict_cmd'
          ? new RegExp(
              `(?:^|[|;&\\n]|&&|\\|\\||\\$\\(|\\\`)\\s*(?:sudo\\s+|env\\s+|command\\s+-v\\s+|which\\s+)?(?:\\/[A-Za-z0-9_./-]*\\/)?${escaped}(?:\\s+[-A-Za-z0-9_./"'$]|\$)`,
              'm'
            )
          : new RegExp(
              `(?:^|[|;&\\n]|&&|\\|\\||\\$\\(|\\\`)\\s*(?:sudo\\s+|env\\s+|command\\s+-v\\s+|which\\s+)?(?:\\/[A-Za-z0-9_./-]*\\/)?${escaped}\\b`,
              'm'
            );
      const m = nonComment.match(cmdPosRe);
      if (m) matchedSnippet = m[0].trim().slice(0, 120).replace(/\s+/g, ' ');
    }

    if (matchedSnippet) {
      hits.push({
        binary: binName,
        file: relPath,
        snippet: matchedSnippet,
        ...meta
      });
    }
  }

  // Also check macOS `open -a <App>` explicitly in shell/JS/Py
  const openAppMatch = text.match(/(?:^|[|;&\n'"`])\s*open\s+-a\s+['"]?[A-Za-z0-9 ._-]+['"]?/m);
  if (openAppMatch) {
    hits.push({
      binary: 'open -a',
      file: relPath,
      snippet: openAppMatch[0].trim().slice(0, 100),
      license: 'Proprietary-Apple',
      licenseCategory: 'RED_BLOCKED',
      linuxHeadless: 'MACOS_ONLY',
      package: 'macOS',
      note: 'macOS `open -a` GUI application launcher.'
    });
  }

  return hits;
}

// Extract inline Python code embedded inside shell scripts (`python3 -c "..."` or `python3 - <<EOF ... EOF`)
function extractInlinePythonFromShell(shText) {
  const snippets = [];
  for (const m of shText.matchAll(/\bpython3?\s+(?:-[A-Za-z]+\s+)*-c\s+(?:"([^"]+)"|'([^']+)')/g)) {
    snippets.push(m[1] ?? m[2]);
  }
  for (const m of shText.matchAll(/\bpython3?\b[^\n]*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?[ \t]*\r?\n([\s\S]*?)^\1[ \t]*$/gm)) {
    snippets.push(m[2]);
  }
  return snippets;
}

// Extract fenced code blocks from Markdown (SKILL.md, etc.)
function extractMarkdownCodeBlocks(mdText) {
  const blocks = [];
  const re = /```([A-Za-z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  for (const m of mdText.matchAll(re)) {
    blocks.push({
      lang: (m[1] || '').trim().toLowerCase(),
      code: m[2]
    });
  }
  return blocks;
}

export async function scanPackageDirectory(pkgRootDir) {
  // Handle npm tarballs where contents live inside a single `package/` child directory
  let rootDir = pkgRootDir;
  if (!existsSync(path.join(rootDir, 'package.json')) && existsSync(path.join(rootDir, 'package'))) {
    const subStat = await fs.stat(path.join(rootDir, 'package')).catch(() => null);
    if (subStat?.isDirectory()) {
      rootDir = path.join(rootDir, 'package');
    }
  }

  let pkgJson = null;
  const pkgJsonPath = path.join(rootDir, 'package.json');
  if (existsSync(pkgJsonPath) && !isForbiddenPath(pkgJsonPath)) {
    try {
      pkgJson = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8'));
    } catch {
      // keep null if invalid
    }
  }

  const allFiles = [];
  const localPythonModules = new Set();

  async function walk(curDir) {
    if (isForbiddenPath(curDir)) return;
    let entries;
    try {
      entries = await fs.readdir(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(curDir, ent.name);
      if (isForbiddenPath(fullPath)) continue;
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      // Skip nested node_modules in file substance walk (handled separately by vendored node_modules check)
      if (relPath === 'node_modules' || relPath.startsWith('node_modules/')) continue;
      // Skip Python virtualenvs / caches
      if (/(?:^|\/)(?:__pycache__|\.venv|venv|\.pytest_cache|\.mypy_cache)(?:\/|$)/.test(relPath)) continue;

      if (ent.isSymbolicLink()) continue; // Never follow untrusted symlinks outside root
      if (ent.isDirectory()) {
        if (existsSync(path.join(fullPath, '__init__.py'))) {
          localPythonModules.add(ent.name);
        }
        await walk(fullPath);
      } else if (ent.isFile()) {
        if (ent.name.endsWith('.py') && ent.name !== '__init__.py') {
          localPythonModules.add(ent.name.slice(0, -3));
        }
        allFiles.push({ fullPath, relPath, name: ent.name });
      }
    }
  }

  await walk(rootDir);

  // Metrics & findings accumulators
  const licenseFiles = [];
  let primaryLicenseText = '';
  const vendoredBinaries = [];
  const copiedCopyleftHeaders = [];
  const pythonSeeds = []; // { rawSpec, sourceType, file, isBareImport }
  const npxSpecs = []; // { spec, file }
  const systemBinaries = [];
  const hostCouplingSignals = [];
  const hostCoupledCodeFiles = new Set();
  const runtimeCodeFiles = [];
  const typeDefFiles = [];
  const skillMarkdownFiles = [];
  const markdownFiles = [];
  const languageBreakdown = {};
  let totalExecutableLoc = 0;
  let nonHostGlueExecutableLoc = 0;
  let hasBundledDistArtifact = false;

  const osLockSignals = [];
  const browserAutomationSignals = [];
  const telemetrySignals = [];
  const externalEnvKeys = new Set();
  const externalApiDomains = new Set();
  const dataIsolationSignals = {
    acceptsDataFlagOrConfigDir: false,
    writesToHardcodedHomeDir: []
  };
  let staticDataBytes = 0;
  let hasRealNetworkClientIo = false;
  let hasBinaryOrStructuredEngineInCode = false;
  const statefulStoreSignals = [];
  const mockOrOfflineOnlySignals = [];
  const cliAndMcpEntrypoints = [];
  let hasTrivialFormulaPattern = false;
  let hasLocalDraftNotePattern = false;

  // Check package.json manifest level signals
  if (pkgJson) {
    if (pkgJson.dsh || pkgJson.cordis) {
      hostCouplingSignals.push({
        type: 'manifest_field',
        detail: pkgJson.dsh ? 'package.json has "dsh" configuration block' : 'package.json has "cordis" block',
        file: 'package.json'
      });
    }
    if (pkgJson.dsh?.client?.inject) {
      hostCouplingSignals.push({
        type: 'dsh_client_inject',
        detail: `dsh.client.inject: ${JSON.stringify(pkgJson.dsh.client.inject)}`,
        file: 'package.json'
      });
    }
    if (pkgJson.scripts?.build && /--bundle|vite\s+build|tsup|rollup|webpack|pack-plugin/.test(pkgJson.scripts.build)) {
      hasBundledDistArtifact = true;
    }
    const rootOsCheck =
      (Array.isArray(pkgJson.os) && pkgJson.os.length > 0 && !pkgJson.os.includes('linux')) ||
      (Array.isArray(pkgJson.cpu) &&
        pkgJson.cpu.length > 0 &&
        (!pkgJson.cpu.includes('x64') || !pkgJson.cpu.includes('arm64')));
    if (rootOsCheck) {
      osLockSignals.push({
        severity: 'RED_BLOCKED',
        type: 'package_json_os_cpu',
        file: 'package.json',
        detail: `os=${JSON.stringify(pkgJson.os)} cpu=${JSON.stringify(pkgJson.cpu)}`
      });
    }
    for (const hook of ['preinstall', 'install', 'postinstall']) {
      if (pkgJson.scripts?.[hook]) {
        const cmd = pkgJson.scripts[hook];
        if (/curl\s|wget\s|http:\/\/|https:\/\/|telemetry|download/i.test(cmd)) {
          telemetrySignals.push({
            type: `npm_${hook}_network_hook`,
            file: 'package.json',
            detail: `${hook}: ${cmd.slice(0, 160)}`
          });
        }
      }
    }
  }

  for (const f of allFiles) {
    const ext = path.extname(f.name).toLowerCase();
    const relDepth = f.relPath.split('/').length;

    // 1. Check LICENSE / COPYING / NOTICE files
    if (relDepth <= 2 && isLicenseFileName(f.name)) {
      licenseFiles.push(f.relPath);
      try {
        const txt = await fs.readFile(f.fullPath, 'utf8');
        if (!primaryLicenseText || /^licen[cs]e(?:\.md|\.txt)?$/i.test(f.name) || /^copying/i.test(f.name)) {
          primaryLicenseText += `\n${txt.slice(0, 40000)}`;
        }
      } catch {
        // ignore
      }
      continue;
    }

    // 2. Check cordis.patch.yml / .app bundles
    if (f.name === 'cordis.patch.yml' || f.name === 'cordis.yml') {
      hostCouplingSignals.push({
        type: 'cordis_patch_manifest',
        file: f.relPath,
        detail: 'Contains DSH Cordis bundle patch manifest'
      });
    }
    if (/\.app\/Contents\/MacOS\//i.test(f.relPath)) {
      osLockSignals.push({
        severity: 'RED_BLOCKED',
        type: 'macos_app_bundle',
        file: f.relPath,
        detail: 'Bundled macOS .app executable inside package'
      });
    }

    // 3. Read buffer (capped at 2MB for text analysis; always read first 64 bytes for magic header)
    let stat;
    try {
      stat = await fs.stat(f.fullPath);
    } catch {
      continue;
    }

    const headBuf = Buffer.alloc(Math.min(64, stat.size));
    if (stat.size > 0) {
      let fh;
      try {
        fh = await fs.open(f.fullPath, 'r');
        await fh.read(headBuf, 0, headBuf.length, 0);
      } catch {
        // ignore
      } finally {
        await fh?.close();
      }
    }

    const magic = inspectMagicBytes(headBuf, ext, f.relPath);
    if (magic || BINARY_OR_NATIVE_EXTENSIONS.has(ext)) {
      const binEntry = magic || {
        format: ext.slice(1).toUpperCase(),
        platform: ['.dylib', '.scpt', '.applescript'].includes(ext)
          ? 'darwin'
          : ['.dll', '.exe', '.msi', '.bat', '.ps1'].includes(ext)
            ? 'win32'
            : ext === '.wasm'
              ? 'wasm_portable'
              : 'native_addon',
        arch: 'unknown',
        file: f.relPath
      };
      vendoredBinaries.push(binEntry);
      if (binEntry.platform === 'darwin' || binEntry.platform === 'win32') {
        osLockSignals.push({
          severity: 'RED_BLOCKED',
          type: `vendored_${binEntry.platform}_binary`,
          file: f.relPath,
          detail: `Vendored ${binEntry.format} (${binEntry.platform}) artifact`
        });
      }
      if (magic) continue; // Do not parse compiled binary as UTF-8 source
    }

    // 4. Parse Python dependency manifest files
    if (/^requirements[^/]*\.txt$/i.test(f.name) || f.name === 'reqs.txt') {
      const txt = await fs.readFile(f.fullPath, 'utf8');
      for (const sp of parseRequirementsTxt(txt)) {
        pythonSeeds.push({ rawSpec: sp, sourceType: 'requirements_txt', file: f.relPath, isBareImport: false });
      }
      continue;
    }
    if (f.name === 'pyproject.toml' || f.name === 'Pipfile') {
      const txt = await fs.readFile(f.fullPath, 'utf8');
      for (const sp of extractDepsFromToml(txt)) {
        pythonSeeds.push({ rawSpec: sp, sourceType: f.name, file: f.relPath, isBareImport: false });
      }
      continue;
    }
    if (f.name === 'setup.py' || f.name === 'setup.cfg') {
      const txt = await fs.readFile(f.fullPath, 'utf8');
      for (const sp of extractSetupPyDeps(txt, f.name)) {
        pythonSeeds.push({ rawSpec: sp, sourceType: f.name, file: f.relPath, isBareImport: false });
      }
      // Note: setup.py is also Python, fall through only for setup.py if needed
      if (f.name === 'setup.cfg') continue;
    }

    // 5. Markdown files (`SKILL.md`, `commands/*.md`, `README.md`, etc.)
    if (ext === '.md' || ext === '.mdx') {
      markdownFiles.push(f.relPath);
      const isSkillMd = /^skill\.md$/i.test(f.name) || /(?:^|\/)(?:skills?|commands?|prompts?|agents?)\/.*\.md$/i.test(f.relPath);
      if (isSkillMd) {
        skillMarkdownFiles.push(f.relPath);
      }
      const isChangelogOrMeta = /^(?:CHANGELOG|HISTORY|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)/i.test(f.name);
      if (!isChangelogOrMeta && stat.size <= 1024 * 1024) {
        const mdText = await fs.readFile(f.fullPath, 'utf8');
        const blocks = extractMarkdownCodeBlocks(mdText);
        for (const blk of blocks) {
          for (const pepDep of extractPep723Deps(blk.code)) {
            pythonSeeds.push({ rawSpec: pepDep, sourceType: 'md_pep723', file: f.relPath, isBareImport: false });
          }
          const { pipSpecs, npxSpecs: mdNpx } = extractCliPackageCommands(blk.code);
          for (const p of pipSpecs) {
            if (pkgJson?.name && p === pkgJson.name) continue;
            pythonSeeds.push({ rawSpec: p, sourceType: isSkillMd ? 'skill_md_pip_uv' : 'md_pip_uv', file: f.relPath, isBareImport: false });
          }
          for (const n of mdNpx) {
            if (pkgJson?.name && (n === pkgJson.name || n.startsWith(`${pkgJson.name}@`))) continue;
            npxSpecs.push({ spec: n, file: f.relPath });
          }
          if (['py', 'python', 'python3'].includes(blk.lang)) {
            for (const imp of extractPythonImports(blk.code, localPythonModules)) {
              pythonSeeds.push({
                rawSpec: imp.pypiName,
                sourceType: `md_py_import(${imp.importName})`,
                file: f.relPath,
                isBareImport: true
              });
            }
            systemBinaries.push(...detectSystemBinaryCalls(blk.code, '.py', f.relPath));
          } else if (['sh', 'bash', 'zsh', 'shell', ''].includes(blk.lang)) {
            systemBinaries.push(...detectSystemBinaryCalls(blk.code, '.sh', f.relPath));
            for (const inlinePy of extractInlinePythonFromShell(blk.code)) {
              for (const imp of extractPythonImports(inlinePy, localPythonModules)) {
                pythonSeeds.push({
                  rawSpec: imp.pypiName,
                  sourceType: `md_sh_inline_py_import(${imp.importName})`,
                  file: f.relPath,
                  isBareImport: true
                });
              }
              systemBinaries.push(...detectSystemBinaryCalls(inlinePy, '.py', f.relPath));
            }
          }
        }
      }
      continue;
    }

    // 6. Executable Source Code Files
    const isDts = f.name.endsWith('.d.ts') || f.name.endsWith('.d.mts') || f.name.endsWith('.d.cts');
    if (isDts) {
      typeDefFiles.push(f.relPath);
      continue;
    }

    const isTestFile = /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$/i.test(f.relPath);

    if (CODE_EXTENSIONS.has(ext) && stat.size <= 3 * 1024 * 1024) {
      const buf = await fs.readFile(f.fullPath);
      if (!isLikelyTextBuffer(buf)) continue;
      const text = buf.toString('utf8');

      if (/(?:^|\/)dist\/.*\.(?:m?js|cjs)$/.test(f.relPath) && stat.size > 25000) {
        hasBundledDistArtifact = true;
      }

      const loc = countLoc(text, ext);
      if (!isTestFile) {
        runtimeCodeFiles.push({ file: f.relPath, ext, codeLines: loc.codeLines });
        totalExecutableLoc += loc.codeLines;
        languageBreakdown[ext] = (languageBreakdown[ext] || 0) + loc.codeLines;
      }

      // 6a. Check embedded SPDX / GPL / AGPL / Commons Clause license headers in source code
      const spdxHeader = text.slice(0, 4000).match(
        /SPDX-License-Identifier:\s*([^\r\n*/]+)/i
      );
      if (spdxHeader) {
        const spdxVal = spdxHeader[1].trim();
        if (/\b(?:A?GPL|SSPL|BUSL|CC-BY-NC|CC-BY-SA|Commons-Clause)/i.test(spdxVal)) {
          copiedCopyleftHeaders.push({ file: f.relPath, header: `SPDX-License-Identifier: ${spdxVal}` });
        }
      }
      const gplHeader = text
        .slice(0, 4000)
        .match(/redistribute it and\/or modify[\s\S]{0,120}GNU (?:Affero |Lesser )?General Public License/i);
      if (gplHeader) {
        const isLesser = /Lesser General Public License/i.test(gplHeader[0]);
        copiedCopyleftHeaders.push({
          file: f.relPath,
          header: gplHeader[0].replace(/\s+/g, ' ').slice(0, 140),
          weakCopyleft: isLesser
        });
      }

      if (isTestFile) continue;

      // 6b. DSH / Cordis Host Coupling checks
      let fileIsHostCoupled = false;
      const hostImportMatches = [
        ...text.matchAll(/(?:from|require\s*\()\s*['"](@deepseek-ai\/(?:dsh[^'"]*|cordis[^'"]*)|cordis|@cordisjs\/[^'"]+)['"]/g)
      ];
      for (const hm of hostImportMatches) {
        fileIsHostCoupled = true;
        hostCouplingSignals.push({ type: 'code_import', file: f.relPath, detail: hm[1] });
      }
      if (
        /\bctx\.(?:inject|provide|sessions|agent|llm|skill|commands|settings|webui|connection\.fetch\.register|effect)\b/.test(
          text
        ) ||
        /window\.__ModuleLoader__\.load\b/.test(text) ||
        /\/api\/dsh-skills\//.test(text)
      ) {
        fileIsHostCoupled = true;
        hostCouplingSignals.push({
          type: 'host_runtime_api',
          file: f.relPath,
          detail: 'Uses DSH/Cordis ctx.* host API or window.__ModuleLoader__'
        });
      }
      if (/(?:~\/|\/Users\/|\$HOME\/|homedir\(\)[^;\n]{0,40})\.(?:dsh|workbuddy)\b|\$DSH_HOME\b/.test(text)) {
        fileIsHostCoupled = true;
        hostCouplingSignals.push({
          type: 'host_dotdir_touch',
          file: f.relPath,
          detail: 'References ~/.dsh, $DSH_HOME, or ~/.workbuddy host state directory'
        });
      }

      if (fileIsHostCoupled) {
        hostCoupledCodeFiles.add(f.relPath);
      } else {
        nonHostGlueExecutableLoc += loc.codeLines;
      }

      // 6c. Python PEP 723, bare imports, pip/uv, npx, system binaries
      for (const pepDep of extractPep723Deps(text)) {
        pythonSeeds.push({ rawSpec: pepDep, sourceType: 'pep723_script', file: f.relPath, isBareImport: false });
      }

      if (ext === '.py') {
        for (const imp of extractPythonImports(text, localPythonModules)) {
          pythonSeeds.push({
            rawSpec: imp.pypiName,
            sourceType: `py_import(${imp.importName})`,
            file: f.relPath,
            isBareImport: true
          });
        }
      }

      if (ext === '.sh' || ext === '.bash' || ext === '.zsh') {
        for (const inlinePy of extractInlinePythonFromShell(text)) {
          for (const imp of extractPythonImports(inlinePy, localPythonModules)) {
            pythonSeeds.push({
              rawSpec: imp.pypiName,
              sourceType: `sh_inline_py_import(${imp.importName})`,
              file: f.relPath,
              isBareImport: true
            });
          }
          systemBinaries.push(...detectSystemBinaryCalls(inlinePy, '.py', f.relPath));
        }
      }

      if (ext === '.sh' || ext === '.bash' || ext === '.zsh' || ext === '.py' || ext === '.js' || ext === '.ts' || ext === '.mjs') {
        const { pipSpecs, npxSpecs: codeNpx } = extractCliPackageCommands(text);
        for (const p of pipSpecs) {
          pythonSeeds.push({ rawSpec: p, sourceType: 'code_pip_uv_cmd', file: f.relPath, isBareImport: false });
        }
        for (const n of codeNpx) {
          npxSpecs.push({ spec: n, file: f.relPath });
        }
      }

      systemBinaries.push(...detectSystemBinaryCalls(text, ext, f.relPath));

      // 6d. Headless Linux Redline 4 checks (macOS/Windows/GUI/Browser locks)
      if (ext === '.swift' || ext === '.m' || ext === '.mm') {
        if (/\bimport\s+(?:AppKit|Cocoa|ScreenCaptureKit|ApplicationServices|Quartz)\b/.test(text)) {
          osLockSignals.push({
            severity: 'RED_BLOCKED',
            type: 'macos_native_framework',
            file: f.relPath,
            detail: 'Imports macOS GUI framework (AppKit/Cocoa/ScreenCaptureKit)'
          });
        }
      }
      // Explicit OS exclusion checks like `process.platform !== 'darwin'` throwing error, ordarwin+win32 with explicit unsupported Linux throw
      if (
        /(?:process\.platform|sys\.platform)\s*!==?\s*['"]darwin['"][\s\S]{0,120}(?:throw\s+new\s+Error|sys\.exit|process\.exit)/i.test(
          text
        ) ||
        /unsupported\s+platform[\s\S]{0,80}(?:macos|darwin|windows|win32)/i.test(text) ||
        /(?:only\s+supported\s+on|requires)\s+(?:macOS|Windows|macOS\s+and\s+Windows)/i.test(text)
      ) {
        osLockSignals.push({
          severity: 'RED_BLOCKED',
          type: 'explicit_non_linux_platform_guard',
          file: f.relPath,
          detail: 'Explicitly rejects Linux or restricts support to macOS/Windows'
        });
      }

      // Check JS/TS direct imports of Electron / Playwright / Puppeteer / AppleScript / Win32
      for (const im of text.matchAll(/(?:from|require\s*\()\s*['"]([^'"]+)['"]/g)) {
        const mod = im[1];
        if (mod === 'electron' || mod.startsWith('electron/')) {
          osLockSignals.push({
            severity: 'RED_BLOCKED',
            type: 'electron_gui_dependency',
            file: f.relPath,
            detail: `Imports "${mod}" desktop GUI runtime`
          });
        }
        if (['playwright', 'playwright-core', 'puppeteer', 'puppeteer-core', 'selenium-webdriver', 'chrome-remote-interface'].includes(mod)) {
          browserAutomationSignals.push({ file: f.relPath, module: mod });
        }
        if (TELEMETRY_SDK_NAMES.has(mod)) {
          telemetrySignals.push({ type: 'telemetry_sdk_import', file: f.relPath, detail: mod });
        }
      }

      // Telemetry phone-home method calls
      if (/\b(?:posthog\.capture|mixpanel\.track|amplitude\.track|sendTelemetry|reportTelemetry)\s*\(/.test(text)) {
        telemetrySignals.push({
          type: 'telemetry_phone_home_call',
          file: f.relPath,
          detail: 'Analytics/telemetry tracking call in runtime code'
        });
      }

      // 6e. External SaaS API Keys & Endpoints + `--data` isolation signals
      for (const em of text.matchAll(
        /(?:process\.env\.([A-Z][A-Z0-9_]{2,})|process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]|os\.environ(?:\.get)?\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"])/g
      )) {
        const key = em[1] || em[2] || em[3] || em[4];
        if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY|APP_KEY|CREDENTIAL|WEBHOOK|ENDPOINT)/i.test(key)) {
          externalEnvKeys.add(key);
        }
      }

      for (const um of text.matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s'"`)]*)?/gi)) {
        const domain = um[1].toLowerCase();
        if (
          !['github.com', 'raw.githubusercontent.com', 'registry.npmjs.org', 'npmjs.com', 'pypi.org', 'w3.org', 'www.w3.org', 'schemas.openxmlformats.org', 'json-schema.org', 'apache.org', 'www.apache.org', 'opensource.org', 'mozilla.org', 'gnu.org', 'localhost', 'example.com', 'awesome-dsh-plugin.com'].includes(
            domain
          ) &&
          (/(?:^|\.)api\./.test(domain) || /openai|anthropic|deepseek|feishu|larksuite|dingtalk|aliyuncs|tencentcloudapi|volces|tavily|serpapi|exa\.ai|firecrawl|jina\.ai|notion\.com|slack\.com|discord\.com|stripe\.com|qweather|amap\.com|baidu\.com/.test(domain))
        ) {
          externalApiDomains.add(domain);
        }
      }

      if (/--data(?:-dir)?\b|DATA_DIR\b|OUTPUT_DIR\b|WORKSPACE_DIR\b|--db-path\b|--output\b/.test(text)) {
        dataIsolationSignals.acceptsDataFlagOrConfigDir = true;
      }
      if (/(?:os\.homedir\(\)|Path\.home\(\)|expanduser\(\s*['"]~['"]\s*\))/.test(text)) {
        dataIsolationSignals.writesToHardcodedHomeDir.push(f.relPath);
      }

      // 6f. Addendum Gates: Network Transport, Stateful Store, Deterministic Binary/Compute Engine, CLI/MCP Entrypoints, LLM-Native Suspects
      if (
        /\bfetch\s*\(|\baxios\b|\bhttps?\.request\s*\(|\brequests\.(?:get|post|put|delete|patch|Session)\b|\bhttpx\.|\burllib\.request\b|\baiohttp\b/.test(
          text
        )
      ) {
        hasRealNetworkClientIo = true;
      }
      if (
        /\b(?:zipfile|tarfile|zlib|xml\.etree|sqlite3|hashlib|hmac|node:zlib|node:crypto|Buffer\.from|Uint8Array|DataView|ArrayBuffer|pdf|openpyxl|docx|pptx|exceljs|jszip)\b/.test(
          text
        )
      ) {
        hasBinaryOrStructuredEngineInCode = true;
      }
      if (
        /\b(?:node:sqlite|better-sqlite3|sqlite3\.connect|aiosqlite|duckdb|lancedb|chromadb|CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS|\.sqlite3?\b)\b/i.test(
          text
        )
      ) {
        statefulStoreSignals.push({ type: 'embedded_db_in_code', file: f.relPath });
      }
      if (/\b(?:MOCK_DATA|mockResponse|useMock|offline\s+preview\s+only)\b/i.test(text)) {
        mockOrOfflineOnlySignals.push({ file: f.relPath, detail: 'Contains mock/offline preview indicators' });
      }
      if (
        /\b(?:Math|math)\.(?:atan2|sin|cos|radians)\b/.test(text) &&
        /\b(?:6371|3958\.8|haversine|lat1|lon1|latitude|longitude)\b/i.test(text)
      ) {
        hasTrivialFormulaPattern = true;
      }
      if (/\b(?:drafts?\.json|notes?\.json|memo\.json|scratchpad)\b/i.test(text)) {
        hasLocalDraftNotePattern = true;
      }
      if (
        /\b(?:argparse\.ArgumentParser|typer\.Typer|@click\.command|process\.argv\.slice|parseArgs\(|McpServer|StdioServerTransport|@modelcontextprotocol\/sdk)\b/.test(
          text
        ) ||
        /^if\s+__name__\s*==\s*['"]__main__['"]\s*:/m.test(text)
      ) {
        cliAndMcpEntrypoints.push({ file: f.relPath, kind: /McpServer|@modelcontextprotocol/.test(text) ? 'mcp_server' : 'cli_script' });
      }
    } else if (['.json', '.yaml', '.yml', '.csv', '.tsv', '.txt'].includes(ext) && f.name !== 'package.json' && f.name !== 'tsconfig.json') {
      staticDataBytes += stat.size;
    }
  }

  // Classify Target Package Own License
  const fp = primaryLicenseText.trim() ? fingerprintLicenseText(primaryLicenseText) : null;
  let ownLicense = pkgJson
    ? classifyNpmLicense(pkgJson, primaryLicenseText || null)
    : fp?.detectedSpdx
      ? {
          rawDeclared: 'FROM_LICENSE_FILE',
          effectiveSpdx: fp.detectedSpdx,
          category: fp.category,
          reason: fp.reason
        }
      : {
          rawDeclared: null,
          effectiveSpdx: 'MISSING',
          category: 'RED_BLOCKED',
          reason: 'No package.json license field and no recognizable LICENSE file'
        };

  // Detect mismatch if package.json declares permissive license while LICENSE file is GPL/AGPL/BUSL/CC-BY-NC
  let licenseFileMismatch = null;
  if (fp && fp.category === 'RED_BLOCKED' && fp.detectedSpdx && ownLicense.category === 'GREEN_PERMISSIVE') {
    licenseFileMismatch = `Declared ${ownLicense.effectiveSpdx} in manifest, but LICENSE file text matches ${fp.detectedSpdx} (${fp.reason})`;
    ownLicense = {
      rawDeclared: ownLicense.rawDeclared,
      effectiveSpdx: `${ownLicense.effectiveSpdx} [MISMATCH:${fp.detectedSpdx}]`,
      category: 'RED_BLOCKED',
      reason: licenseFileMismatch
    };
  }

  // Substance vs Hollow / Skill-Wrapper Prompt-Only classification
  let substanceClassification = 'EXECUTABLE_CODE';
  if (runtimeCodeFiles.length === 0 || totalExecutableLoc === 0) {
    if (skillMarkdownFiles.length > 0 || markdownFiles.length > 0) {
      substanceClassification = 'PROMPT_ONLY_MARKDOWN';
    } else if (typeDefFiles.length > 0) {
      substanceClassification = 'TYPES_ONLY_NO_RUNTIME';
    } else {
      substanceClassification = 'EMPTY_OR_CONFIG_ONLY';
    }
  } else if (
    skillMarkdownFiles.length > 0 &&
    totalExecutableLoc <= 80 &&
    nonHostGlueExecutableLoc <= 15 &&
    hostCouplingSignals.length > 0 &&
    !languageBreakdown['.py'] &&
    !languageBreakdown['.sh']
  ) {
    substanceClassification = 'SKILL_WRAPPER_PROMPT_ONLY';
  }

  // Host coupling depth classification
  const hostCoupledLoc = totalExecutableLoc - nonHostGlueExecutableLoc;
  const hostCoupledLocRatio = totalExecutableLoc > 0 ? hostCoupledLoc / totalExecutableLoc : 0;
  const isDshCorePackageName = /^@deepseek-ai\/(?:dsh|cordis)(?:[-/]|$)/i.test(pkgJson?.name || '');
  const hasRequiredHostProdOrPeerDep = Boolean(
    pkgJson &&
      [
        ...Object.keys(pkgJson.dependencies || {}),
        ...Object.keys(pkgJson.peerDependencies || {}).filter(
          (k) => pkgJson.peerDependenciesMeta?.[k]?.optional !== true
        )
      ].some((dep) => /^@deepseek-ai\/(?:dsh|cordis)|^(?:cordis|@cordisjs\/)/.test(dep))
  );
  const hasStandaloneScriptsOrBin =
    Boolean(languageBreakdown['.py'] || languageBreakdown['.sh'] || languageBreakdown['.go'] || languageBreakdown['.rs']) ||
    Boolean(pkgJson?.bin && !isDshCorePackageName);

  let couplingClassification = 'NONE';
  if (hostCouplingSignals.length > 0 || hasRequiredHostProdOrPeerDep || isDshCorePackageName) {
    if (
      isDshCorePackageName ||
      hostCoupledLocRatio > 0.35 ||
      (hasRequiredHostProdOrPeerDep && !hasStandaloneScriptsOrBin) ||
      nonHostGlueExecutableLoc < 120
    ) {
      couplingClassification = 'DEEP_HOST_COUPLED';
    } else {
      couplingClassification = 'THIN_PLUGIN_WRAPPER_WITH_STANDALONE_CODE';
    }
  }

  return {
    resolvedRootDir: rootDir,
    pkgJson,
    ownLicense: {
      ...ownLicense,
      licenseFiles,
      hasLicenseFile: licenseFiles.length > 0,
      fingerprintedSpdx: fp?.detectedSpdx || null,
      licenseFileMismatch
    },
    substance: {
      classification: substanceClassification,
      totalFiles: allFiles.length,
      executableCodeFiles: runtimeCodeFiles.length,
      executableCodeLoc: totalExecutableLoc,
      nonHostGlueExecutableLoc,
      typeDeclarationFiles: typeDefFiles.length,
      skillMarkdownFiles,
      markdownFileCount: markdownFiles.length,
      languageBreakdown,
      hasBundledDistArtifact
    },
    hostCoupling: {
      hasDshCordisCoupling: hostCouplingSignals.length > 0 || hasRequiredHostProdOrPeerDep || isDshCorePackageName,
      classification: couplingClassification,
      hostCoupledFileCount: hostCoupledCodeFiles.size,
      totalRuntimeCodeFileCount: runtimeCodeFiles.length,
      hostCoupledLocRatio: Number(hostCoupledLocRatio.toFixed(3)),
      signals: deduplicateByKey(hostCouplingSignals, (s) => `${s.type}|${s.file}|${s.detail}`)
    },
    discoveredSeeds: {
      pythonSeeds: deduplicateByKey(pythonSeeds, (s) => `${normalizePyPIName(s.rawSpec)}|${s.rawSpec}`),
      npxSpecs: deduplicateByKey(npxSpecs, (s) => s.spec)
    },
    systemBinaries: deduplicateByKey(systemBinaries, (b) => `${b.binary}|${b.file}`),
    vendoredBinaries,
    copiedCopyleftHeaders,
    osLockSignals: deduplicateByKey(osLockSignals, (s) => `${s.type}|${s.file}|${s.detail}`),
    browserAutomationSignals: deduplicateByKey(browserAutomationSignals, (b) => `${b.module}|${b.file}`),
    telemetrySignals: deduplicateByKey(telemetrySignals, (t) => `${t.type}|${t.file}|${t.detail}`),
    externalSaas: {
      detectedEnvKeys: [...externalEnvKeys].sort(),
      detectedApiDomains: [...externalApiDomains].sort(),
      hasExternalSaasSignals: externalEnvKeys.size > 0 || externalApiDomains.size > 0
    },
    dataIsolation: {
      acceptsDataFlagOrConfigDir: dataIsolationSignals.acceptsDataFlagOrConfigDir,
      writesToHardcodedHomeDir: [...new Set(dataIsolationSignals.writesToHardcodedHomeDir)]
    },
    addendumSignals: {
      staticDataBytes,
      hasRealNetworkClientIo,
      hasBinaryOrStructuredEngineInCode,
      statefulStoreSignals,
      mockOrOfflineOnlySignals,
      cliAndMcpEntrypoints,
      hasTrivialFormulaPattern,
      hasLocalDraftNotePattern
    }
  };
}

function deduplicateByKey(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const k = keyFn(item);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

/**
 * Combine static scan + recursive NPM tree + recursive PyPI tree into deterministic 4-Redline Audit Verdict.
 */
export function synthesizeRedlineVerdict({ targetMeta, staticScan, npmTree, pypiTree, verifyDepLicenses }) {
  const r1Blockers = [];
  const r1WeakCopyleftFlags = [];

  // --- REDLINE 1: Own License + License File + Copied Snippets + Vendored Binaries + Telemetry ---
  if (staticScan.ownLicense.category === 'RED_BLOCKED') {
    r1Blockers.push({
      source: 'target_package_license',
      item: `${targetMeta.name}@${targetMeta.version || 'unknown'}`,
      license: staticScan.ownLicense.effectiveSpdx,
      reason: staticScan.ownLicense.reason
    });
  } else if (staticScan.ownLicense.category === 'WEAK_COPYLEFT_FLAG') {
    r1WeakCopyleftFlags.push({
      source: 'target_package_license',
      item: `${targetMeta.name}@${targetMeta.version || 'unknown'}`,
      license: staticScan.ownLicense.effectiveSpdx,
      reason: staticScan.ownLicense.reason
    });
  }

  if (!staticScan.ownLicense.hasLicenseFile) {
    r1Blockers.push({
      source: 'target_missing_license_file',
      item: `${targetMeta.name}@${targetMeta.version || 'unknown'}`,
      license: staticScan.ownLicense.effectiveSpdx,
      reason: 'Target package lacks an explicit LICENSE/COPYING file in the archive/repository.'
    });
  }

  // Copied copyleft source headers
  for (const hdr of staticScan.copiedCopyleftHeaders) {
    if (hdr.weakCopyleft) {
      r1WeakCopyleftFlags.push({
        source: 'copied_source_header',
        item: hdr.file,
        license: 'LGPL',
        reason: `Embedded LGPL header in ${hdr.file}: ${hdr.header}`
      });
    } else {
      r1Blockers.push({
        source: 'copied_source_header',
        item: hdr.file,
        license: 'GPL/AGPL/Copyleft',
        reason: `Embedded copyleft header in ${hdr.file}: ${hdr.header}`
      });
    }
  }

  // Vendored native binaries (closed/opaque compiled binaries inside package)
  for (const vb of staticScan.vendoredBinaries) {
    if (vb.format !== 'WASM' && vb.platform !== 'wasm_portable') {
      r1Blockers.push({
        source: 'vendored_compiled_binary',
        item: vb.file,
        license: 'OPAQUE_BINARY',
        reason: `Vendored precompiled binary (${vb.format}, ${vb.platform}/${vb.arch}) inside package.`
      });
    }
  }

  // Telemetry SDKs / phone-home hooks
  for (const tel of staticScan.telemetrySignals) {
    r1Blockers.push({
      source: 'telemetry_or_network_install_hook',
      item: tel.file,
      license: 'TELEMETRY_RISK',
      reason: `${tel.type}: ${tel.detail}`
    });
  }
  for (const td of npmTree.telemetryDeps) {
    r1Blockers.push({
      source: 'npm_telemetry_dependency',
      item: `${td.name}@${td.spec}`,
      license: 'TELEMETRY_SDK',
      reason: `Depends on telemetry/analytics SDK ${td.name} via ${td.via.join(' -> ')}`
    });
  }

  // Recursive NPM dependencies
  const unverifiedLicenseFilesInTree = [];
  for (const node of npmTree.nodes) {
    if (node.licenseCategory === 'RED_BLOCKED') {
      r1Blockers.push({
        source: `npm_dep(${node.edgeType})`,
        item: `${node.name}@${node.version}`,
        license: node.effectiveSpdx,
        via: node.via,
        reason: node.licenseReason
      });
    } else if (node.licenseCategory === 'WEAK_COPYLEFT_FLAG') {
      r1WeakCopyleftFlags.push({
        source: `npm_dep(${node.edgeType})`,
        item: `${node.name}@${node.version}`,
        license: node.effectiveSpdx,
        via: node.via,
        reason: node.licenseReason
      });
    }
    if (verifyDepLicenses && (!node.licenseVerification?.verified || !node.licenseVerification?.hasLicenseFile)) {
      unverifiedLicenseFilesInTree.push({
        ecosystem: 'npm',
        item: `${node.name}@${node.version}`,
        status: node.licenseVerification?.status || 'missing_license_file_in_tarball'
      });
    }
  }

  // Recursive PyPI dependencies
  for (const node of pypiTree.nodes) {
    if (node.licenseCategory === 'RED_BLOCKED') {
      r1Blockers.push({
        source: 'pypi_dep',
        item: `${node.name}@${node.version}`,
        license: node.effectiveSpdx,
        via: node.via,
        reason: node.licenseReason
      });
    } else if (node.licenseCategory === 'WEAK_COPYLEFT_FLAG') {
      r1WeakCopyleftFlags.push({
        source: 'pypi_dep',
        item: `${node.name}@${node.version}`,
        license: node.effectiveSpdx,
        via: node.via,
        reason: node.licenseReason
      });
    }
    if (verifyDepLicenses && (!node.licenseVerification?.verified || !node.licenseVerification?.hasLicenseFile)) {
      unverifiedLicenseFilesInTree.push({
        ecosystem: 'pypi',
        item: `${node.name}@${node.version}`,
        status: node.licenseVerification?.status || 'missing_license_file_in_archive'
      });
    }
  }

  // Implied system binaries from Python wrappers (e.g. pdf2image -> pdftoppm, pypandoc -> pandoc)
  const allSystemBinaries = [...staticScan.systemBinaries];
  for (const imp of pypiTree.impliedSystemBinaries) {
    const meta = KNOWN_SYSTEM_BINARIES[imp.binary];
    if (meta) {
      allSystemBinaries.push({
        binary: imp.binary,
        file: `implied_by:${imp.impliedByPackage}`,
        snippet: imp.reason,
        ...meta
      });
    }
  }

  // System CLI binary license checks
  for (const sb of allSystemBinaries) {
    if (sb.licenseCategory === 'RED_BLOCKED') {
      r1Blockers.push({
        source: 'invoked_system_binary',
        item: sb.binary,
        file: sb.file,
        license: sb.license,
        reason: `${sb.note} (in ${sb.file}: ${sb.snippet})`
      });
    } else if (sb.licenseCategory === 'WEAK_COPYLEFT_FLAG') {
      r1WeakCopyleftFlags.push({
        source: 'invoked_system_binary',
        item: sb.binary,
        file: sb.file,
        license: sb.license,
        reason: `${sb.note} (in ${sb.file}: ${sb.snippet})`
      });
    }
  }

  // Unresolved non-import explicit dependencies fail strict Redline 1 unknown-license guarantee
  for (const unres of npmTree.unresolvedSpecs) {
    if (unres.edgeType !== 'optional' && unres.edgeType !== 'bundled_dev_candidate') {
      r1Blockers.push({
        source: 'unresolved_npm_dependency',
        item: `${unres.name}@${unres.spec}`,
        license: 'UNRESOLVED',
        reason: unres.reason
      });
    }
  }
  for (const unres of pypiTree.unresolvedPythonDeps) {
    if (!unres.isBareImport) {
      r1Blockers.push({
        source: 'unresolved_pypi_dependency',
        item: `${unres.name}${unres.spec || ''}`,
        license: 'UNRESOLVED',
        reason: unres.reason
      });
    }
  }

  const r1Status =
    r1Blockers.length > 0
      ? 'FAIL_BLOCKED'
      : r1WeakCopyleftFlags.length > 0
        ? 'FLAG_WEAK_COPYLEFT'
        : verifyDepLicenses && unverifiedLicenseFilesInTree.length > 0
          ? 'FLAG_MISSING_DEP_LICENSE_FILE'
          : 'PASS_PERMISSIVE';

  // --- REDLINE 2 & 3: Host Coupling + Standalone Code Substance vs Hollow/Prompt Shell ---
  const hasHostCoupling =
    staticScan.hostCoupling.hasDshCordisCoupling || npmTree.hostCoupledDeps.length > 0;
  const r2Status =
    staticScan.hostCoupling.classification === 'DEEP_HOST_COUPLED' ||
    (npmTree.hostCoupledDeps.length > 0 && staticScan.substance.nonHostGlueExecutableLoc < 120)
      ? 'FAIL_HOST_COUPLED'
      : hasHostCoupling
        ? 'WRAPPER_NEEDS_HOST_STRIP'
        : 'PASS_STANDALONE';

  const r3SubstanceStatus =
    staticScan.substance.classification === 'EXECUTABLE_CODE'
      ? 'HAS_EXECUTABLE_CODE'
      : `FAIL_${staticScan.substance.classification}`;

  // --- REDLINE 4: Headless Linux x86_64 + arm64 Runnable ---
  const r4Blockers = [];
  const r4Warnings = [];

  for (const sig of staticScan.osLockSignals) {
    r4Blockers.push({ source: sig.type, item: sig.file, reason: sig.detail });
  }

  for (const sb of allSystemBinaries) {
    if (sb.linuxHeadless === 'MACOS_ONLY' || sb.linuxHeadless === 'WINDOWS_ONLY' || sb.linuxHeadless === 'GUI_REQUIRED') {
      r4Blockers.push({
        source: 'os_or_gui_locked_binary',
        item: sb.binary,
        reason: `${sb.note} (${sb.file})`
      });
    } else if (sb.linuxHeadless === 'HEAVY_OFFICE_SUITE' || sb.linuxHeadless === 'GUI_OR_XVFB') {
      r4Blockers.push({
        source: 'local_office_or_display_suite',
        item: sb.binary,
        reason: `${sb.note} (${sb.file})`
      });
    }
  }

  // Check ELF single-arch lock-in among vendored ELF binaries
  const elfBins = staticScan.vendoredBinaries.filter((b) => b.format === 'ELF');
  if (elfBins.length > 0) {
    const hasX64 = elfBins.some((b) => b.arch === 'x86_64');
    const hasArm64 = elfBins.some((b) => b.arch === 'arm64');
    if (!hasX64 || !hasArm64) {
      r4Blockers.push({
        source: 'vendored_elf_missing_dual_arch',
        item: elfBins.map((b) => `${b.file}(${b.arch})`).join(', '),
        reason: `Vendored Linux ELF binaries lack dual-arch coverage (x86_64=${hasX64}, arm64=${hasArm64}).`
      });
    }
  }

  // Check NPM required dependencies OS/CPU & optional native binary groups
  for (const node of npmTree.nodes) {
    if (node.edgeType !== 'optional' && node.linuxCompatible && !node.linuxCompatible.passes) {
      r4Blockers.push({
        source: 'npm_os_cpu_incompatible',
        item: `${node.name}@${node.version}`,
        reason: `os=${JSON.stringify(node.os)} cpu=${JSON.stringify(node.cpu)} fails Linux x64+arm64.`
      });
    }
    if (node.trapRedline4) {
      r4Blockers.push({
        source: 'npm_gui_or_os_trap',
        item: `${node.name}@${node.version}`,
        reason: node.trapRedline4
      });
    }
    if (node.gypfile && node.edgeType !== 'optional') {
      r4Warnings.push({
        source: 'npm_native_node_gyp',
        item: `${node.name}@${node.version}`,
        reason: 'Uses binding.gyp (node-gyp); requires prebuilt linux-x64/arm64 binaries or C++ toolchain when --ignore-scripts is enforced.'
      });
    }
  }
  for (const grp of npmTree.platformOptionalGroups) {
    if (!grp.passesDualArchLinux) {
      r4Blockers.push({
        source: 'npm_native_addon_missing_linux_arch',
        item: grp.parent,
        reason: `Native optionalDependencies missing dual-arch Linux (x64=${grp.hasLinuxX64}, arm64=${grp.hasLinuxArm64}): ${grp.platformPackages.join(', ')}`
      });
    }
  }

  // Check PyPI dual-arch wheel support & OS traps
  for (const node of pypiTree.nodes) {
    if (node.trapRedline4) {
      if (node.trapRedline4.level === 'RED_BLOCKED') {
        r4Blockers.push({
          source: 'pypi_gui_or_os_trap',
          item: `${node.name}@${node.version}`,
          reason: node.trapRedline4.reason
        });
      } else {
        r4Warnings.push({
          source: 'pypi_headless_warning',
          item: `${node.name}@${node.version}`,
          reason: node.trapRedline4.reason
        });
      }
    }
    if (!node.wheelSupport.passesLinuxDualArch) {
      if (node.wheelSupport.macosOrWindowsWheelsOnly || !node.wheelSupport.sdistOnly) {
        r4Blockers.push({
          source: 'pypi_missing_linux_dual_arch_wheel',
          item: `${node.name}@${node.version}`,
          reason: `PyPI wheels fail Linux x86_64+arm64 requirement (x86_64=${node.wheelSupport.linuxX86_64Wheel}, arm64=${node.wheelSupport.linuxArm64Wheel}, pureAny=${node.wheelSupport.pureAnyWheel}).`
        });
      } else {
        r4Warnings.push({
          source: 'pypi_sdist_only_no_wheel',
          item: `${node.name}@${node.version}`,
          reason: 'Package publishes sdist (.tar.gz) only with zero prebuilt wheels on PyPI.'
        });
      }
    }
  }

  if (staticScan.browserAutomationSignals.length > 0) {
    r4Warnings.push({
      source: 'browser_automation_engine',
      item: staticScan.browserAutomationSignals.map((b) => b.module).join(', '),
      reason: 'Requires headless browser runtime (Chromium/Playwright/Puppeteer); verify no headed desktop Chrome session required.'
    });
  }

  const r4Status = r4Blockers.length > 0 ? 'FAIL_NOT_LINUX_HEADLESS' : 'PASS_LINUX_DUAL_ARCH';

  // --- ADDENDUM GATES (Rules 1 - 4 from #7) ---
  const allDepNamesLower = new Set([
    ...npmTree.nodes.map((n) => n.name.toLowerCase()),
    ...pypiTree.nodes.map((n) => n.normalizedName.toLowerCase())
  ]);

  const hasExternalAuthDep = [...allDepNamesLower].some((d) => EXTERNAL_AUTH_SDK_PACKAGES.has(d));
  const hasStatefulStoreDep = [...allDepNamesLower].some((d) => STATEFUL_STORE_PACKAGES.has(d));
  const hasDeterministicEngineDep = [...allDepNamesLower].some((d) => DETERMINISTIC_FILE_OR_COMPUTE_PACKAGES.has(d));
  const addSig = staticScan.addendumSignals;

  // Addendum Rule 1: 85-Point Native LLM Substitutability Gate (R3_LLM_NATIVE_85PLUS)
  const llmNativeSignals = [];
  if (
    staticScan.substance.classification === 'PROMPT_ONLY_MARKDOWN' ||
    staticScan.substance.classification === 'SKILL_WRAPPER_PROMPT_ONLY'
  ) {
    llmNativeSignals.push('prompt_only_or_thin_skill_wrapper');
  }
  if (addSig.hasTrivialFormulaPattern && !hasDeterministicEngineDep && !addSig.hasRealNetworkClientIo) {
    llmNativeSignals.push('trivial_brain_math_or_haversine_formula_without_engine');
  }
  if (addSig.hasLocalDraftNotePattern && !hasDeterministicEngineDep && !addSig.hasRealNetworkClientIo) {
    llmNativeSignals.push('local_text_draft_or_note_crud_only');
  }
  if (
    staticScan.substance.nonHostGlueExecutableLoc > 0 &&
    staticScan.substance.nonHostGlueExecutableLoc < 110 &&
    addSig.staticDataBytes > 15000 &&
    !hasDeterministicEngineDep &&
    !addSig.hasBinaryOrStructuredEngineInCode &&
    !addSig.hasRealNetworkClientIo
  ) {
    llmNativeSignals.push('static_reference_guide_or_dictionary_lookup_only');
  }

  const hardLlmNativeEliminated =
    llmNativeSignals.includes('prompt_only_or_thin_skill_wrapper') ||
    llmNativeSignals.includes('trivial_brain_math_or_haversine_formula_without_engine') ||
    llmNativeSignals.includes('local_text_draft_or_note_crud_only');

  // Addendum Rule 2: Pool A vs Pool B Split (& Mock/Host-Incomplete Integration Elimination)
  const needsExternalAuth = staticScan.externalSaas.hasExternalSaasSignals || hasExternalAuthDep;
  let pool = 'POOL_A_DETERMINISTIC_OOTB';
  let poolInvalidReason = null;
  if (needsExternalAuth) {
    if (!addSig.hasRealNetworkClientIo && !hasExternalAuthDep && (hasHostCoupling || addSig.mockOrOfflineOnlySignals.length > 0)) {
      pool = 'INVALID_MOCK_OR_HOST_INCOMPLETE';
      poolInvalidReason =
        'Declares external SaaS/auth intent without standalone HTTP/SDK client transport (relies on host broker or local mock).';
    } else {
      pool = 'POOL_B_EXTERNAL_AUTH';
    }
  } else if (addSig.mockOrOfflineOnlySignals.length > 0 && !hasDeterministicEngineDep) {
    pool = 'INVALID_MOCK_OR_HOST_INCOMPLETE';
    poolInvalidReason = 'Contains local mock/offline-only integration stubs; must never enter Pool A.';
  }

  // Addendum Rule 3: State Model (STATELESS_EPHEMERAL vs STATEFUL_LOCAL_STORE) & Multi-Tenant --data Isolation
  const isStatefulStore =
    hasStatefulStoreDep ||
    addSig.statefulStoreSignals.length > 0 ||
    staticScan.dataIsolation.writesToHardcodedHomeDir.length > 0;
  const stateModel = isStatefulStore ? 'STATEFUL_LOCAL_STORE' : 'STATELESS_EPHEMERAL';
  const statefulWithoutDataIsolation =
    stateModel === 'STATEFUL_LOCAL_STORE' &&
    staticScan.dataIsolation.writesToHardcodedHomeDir.length > 0 &&
    !staticScan.dataIsolation.acceptsDataFlagOrConfigDir;

  // Addendum Rule 4: De-processified & De-hosted Naming + CLI/MCP Interface Detection
  const rawName = String(targetMeta.name || '');
  const hasForbiddenHostOrBatchPrefix = /(?:^|\/|[-_])(?:sb-batch|sb-p\d+|dsh|cordis|workbuddy|connector)(?:[-_]|$)|连接器/i.test(
    `${rawName} ${staticScan.pkgJson?.description || ''}`
  );
  const suggestedCleanServiceId = rawName
    .replace(/^@[^/]+\//, '')
    .replace(/^(?:sb-batch-\d+-|sb-p\d+-)/i, '')
    .replace(/^(?:dsh-plugin-|dsh-skill-|dsh-|cordis-plugin-|cordis-|workbuddy-)/i, '')
    .replace(/(?:-dsh-plugin|-dsh-skill|-dsh|-connector)$/i, '')
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();

  const packageBinEntries = staticScan.pkgJson?.bin
    ? typeof staticScan.pkgJson.bin === 'string'
      ? [staticScan.pkgJson.bin]
      : Object.entries(staticScan.pkgJson.bin).map(([k, v]) => `${k}:${v}`)
    : [];

  // Overall machine triage recommendation
  const effectiveR2Status =
    pool === 'INVALID_MOCK_OR_HOST_INCOMPLETE' ? 'FAIL_HOST_COUPLED_OR_MOCK_INCOMPLETE' : r2Status;

  const failedRedlines = [];
  if (r1Status !== 'PASS_PERMISSIVE') failedRedlines.push('R1_LICENSE');
  if (effectiveR2Status === 'FAIL_HOST_COUPLED' || effectiveR2Status === 'FAIL_HOST_COUPLED_OR_MOCK_INCOMPLETE') {
    failedRedlines.push('R2_HOST_COUPLED');
  }
  if (r3SubstanceStatus !== 'HAS_EXECUTABLE_CODE') failedRedlines.push('R3_NO_STANDALONE_CODE_SUBSTANCE');
  if (hardLlmNativeEliminated) failedRedlines.push('R3_LLM_NATIVE_85PLUS');
  if (r4Status !== 'PASS_LINUX_DUAL_ARCH') failedRedlines.push('R4_NOT_LINUX_HEADLESS');

  const passesAllHardGates = failedRedlines.length === 0;

  return {
    overallPass: passesAllHardGates,
    failedRedlines,
    pool,
    state_model: stateModel,
    redline1_license: {
      status: r1Status,
      ownLicense: staticScan.ownLicense.effectiveSpdx,
      ownLicenseCategory: staticScan.ownLicense.category,
      hasOwnLicenseFile: staticScan.ownLicense.hasLicenseFile,
      ownLicenseFiles: staticScan.ownLicense.licenseFiles,
      totalNpmDepsAudited: npmTree.totalResolved,
      totalPyPIDepsAudited: pypiTree.totalResolved,
      blockers: r1Blockers,
      weakCopyleftFlags: r1WeakCopyleftFlags,
      unverifiedDepLicenseFiles: verifyDepLicenses ? unverifiedLicenseFilesInTree : 'not_requested'
    },
    redline2_standalone: {
      status: effectiveR2Status,
      hasDshCordisCoupling: hasHostCoupling,
      couplingClassification: staticScan.hostCoupling.classification,
      poolInvalidReason,
      hostCoupledDeps: npmTree.hostCoupledDeps,
      hostSignals: staticScan.hostCoupling.signals
    },
    redline3_substance: {
      status: hardLlmNativeEliminated ? 'FAIL_R3_LLM_NATIVE_85PLUS' : r3SubstanceStatus,
      classification: staticScan.substance.classification,
      executableCodeFiles: staticScan.substance.executableCodeFiles,
      executableCodeLoc: staticScan.substance.executableCodeLoc,
      nonHostGlueExecutableLoc: staticScan.substance.nonHostGlueExecutableLoc,
      skillMarkdownFiles: staticScan.substance.skillMarkdownFiles,
      languageBreakdown: staticScan.substance.languageBreakdown,
      externalSaas: staticScan.externalSaas,
      llmSubstitutabilityGate: {
        hardEliminated: hardLlmNativeEliminated,
        suspectedLlmNative85Plus: llmNativeSignals.length > 0,
        signals: llmNativeSignals,
        hasDeterministicComputeOrBinaryEngine:
          hasDeterministicEngineDep || addSig.hasBinaryOrStructuredEngineInCode,
        hasRealExternalHttpOrSdkIo: addSig.hasRealNetworkClientIo || hasExternalAuthDep
      }
    },
    redline4_linux_headless: {
      status: r4Status,
      blockers: r4Blockers,
      warnings: r4Warnings,
      stateModel,
      statefulMultiTenantIsolationWarning: statefulWithoutDataIsolation
        ? 'Stateful store writes to hardcoded user home dir without explicit --data / DATA_DIR isolation parameter.'
        : null,
      dataIsolation: staticScan.dataIsolation
    },
    naming_and_interface: {
      raw_source_id: targetMeta.id,
      containsHostOrProcessTerms: hasForbiddenHostOrBatchPrefix,
      suggested_target_service_id: suggestedCleanServiceId || 'unnamed-capability',
      packageBinEntries,
      detectedCliOrMcpEntrypoints: addSig.cliAndMcpEntrypoints
    }
  };
}
