// Strict safety & Redline classification constants for SSP Enterprise Capability Market Auditor

export const FORBIDDEN_PATH_PATTERNS = [
  /(?:^|\/)\.cc-switch(?:\/|$)/i,
  /(?:^|\/)\.codex\/auth\.json$/i,
  /(?:^|\/)\.dsh\/sessions(?:\/|$)/i,
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.pypirc$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|\/)credentials\.json$/i,
  /(?:^|\/)auth\.json$/i,
  /(?:^|\/)\.git(?:\/|$)/
];

export function isForbiddenPath(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  const base = normalized.split('/').pop() || '';
  if (base === '.env' || base.startsWith('.env.')) return true;
  return FORBIDDEN_PATH_PATTERNS.some((re) => re.test(normalized));
}

// Redline 1: Canonical SPDX IDs allowed under GREEN_PERMISSIVE
export const GREEN_PERMISSIVE_SPDX = new Set([
  'MIT',
  'MIT-0',
  'MIT-CMU',
  'HPND',
  'HPND-SELL-VARIANT',
  'APACHE-2.0',
  'BSD-2-CLAUSE',
  'BSD-3-CLAUSE',
  'BSD-2-CLAUSE-PATENT',
  'BSD-1-CLAUSE',
  '0BSD',
  'ISC',
  'PSF-2.0',
  'PYTHON-2.0',
  'PYTHON-2.0.1',
  'ZLIB',
  'UNLICENSE',
  'CC0-1.0',
  'BLUEOAK-1.0.0',
  'BSL-1.0', // Boost Software License 1.0 (NOT BUSL!)
  'ARTISTIC-2.0',
  'X11'
]);

// Redline 1: Weak copyleft (flagged explicitly for strict scrutiny / elimination under strict permissive-only policy)
export const WEAK_COPYLEFT_PREFIXES = [
  'LGPL-',
  'LGPLV',
  'MPL-2.0',
  'MPL-1.1',
  'MPL-1.0',
  'EPL-1.0',
  'EPL-2.0',
  'CDDL-1.0',
  'CDDL-1.1',
  'CPL-1.0',
  'EUPL-',
  'OSL-'
];

// Redline 1: Hard blocked (copyleft, source-available, non-commercial, proprietary, unknown)
export const RED_BLOCKED_PREFIXES = [
  'AGPL',
  'GPL',
  'SSPL',
  'BUSL',
  'BSL-1.1',
  'CC-BY-NC',
  'CC-BY-SA',
  'CC-BY-ND',
  'COMMONS-CLAUSE',
  'UNLICENSED',
  'PROPRIETARY',
  'COMMERCIAL',
  'ELASTIC-2.0',
  'FSL-',
  'POLYFORM-',
  'NPSL',
  'CPAL-'
];

// Python 3.8 - 3.13 Standard Library top-level module names (never query PyPI for these)
export const PYTHON_STDLIB_MODULES = new Set([
  '__future__', '__main__', '_thread', 'abc', 'aifc', 'argparse', 'array', 'ast',
  'asynchat', 'asyncio', 'asyncore', 'atexit', 'audioop', 'base64', 'bdb', 'binascii',
  'binhex', 'bisect', 'builtins', 'bz2', 'calendar', 'cgi', 'cgitb', 'chunk', 'cmath',
  'cmd', 'code', 'codecs', 'codeop', 'collections', 'colorsys', 'compileall', 'concurrent',
  'configparser', 'contextlib', 'contextvars', 'copy', 'copyreg', 'cProfile', 'crypt',
  'csv', 'ctypes', 'curses', 'dataclasses', 'datetime', 'dbm', 'decimal', 'difflib',
  'dis', 'distutils', 'doctest', 'email', 'encodings', 'ensurepip', 'enum', 'errno',
  'faulthandler', 'fcntl', 'filecmp', 'fileinput', 'fnmatch', 'formatter', 'fractions',
  'ftplib', 'functools', 'gc', 'getopt', 'getpass', 'gettext', 'glob', 'graphlib', 'grp',
  'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'idlelib', 'imaplib', 'imghdr',
  'imp', 'importlib', 'inspect', 'io', 'ipaddress', 'itertools', 'json', 'keyword',
  'lib2to3', 'linecache', 'locale', 'logging', 'lzma', 'mailbox', 'mailcap', 'marshal',
  'math', 'mimetypes', 'mmap', 'modulefinder', 'msilib', 'msvcrt', 'multiprocessing',
  'netrc', 'nis', 'nntplib', 'numbers', 'operator', 'optparse', 'os', 'ossaudiodev',
  'parser', 'pathlib', 'pdb', 'pickle', 'pickletools', 'pipes', 'pkgutil', 'platform',
  'plistlib', 'poplib', 'posix', 'posixpath', 'pprint', 'profile', 'pstats', 'pty',
  'pwd', 'py_compile', 'pyclbr', 'pydoc', 'queue', 'quopri', 'random', 're', 'readline',
  'reprlib', 'resource', 'rlcompleter', 'runpy', 'sched', 'secrets', 'select', 'selectors',
  'shelve', 'shlex', 'shutil', 'signal', 'site', 'smtpd', 'smtplib', 'sndhdr', 'socket',
  'socketserver', 'spwd', 'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'stringprep',
  'struct', 'subprocess', 'sunau', 'symbol', 'symtable', 'sys', 'sysconfig', 'syslog',
  'tabnanny', 'tarfile', 'telnetlib', 'tempfile', 'termios', 'test', 'textwrap',
  'threading', 'time', 'timeit', 'tkinter', 'token', 'tokenize', 'tomllib', 'trace',
  'traceback', 'tracemalloc', 'tty', 'turtle', 'turtledemo', 'types', 'typing',
  'unicodedata', 'unittest', 'urllib', 'uu', 'uuid', 'venv', 'warnings', 'wave',
  'weakref', 'webbrowser', 'winreg', 'winsound', 'wsgiref', 'xdrlib', 'xml', 'xmlrpc',
  'zipapp', 'zipfile', 'zipimport', 'zlib', 'zoneinfo',
  // Common packaging meta-modules usually preinstalled in venvs
  'pip', 'setuptools', 'wheel', 'pkg_resources'
]);

// Python top-level import name -> canonical PyPI distribution name
export const PYTHON_IMPORT_TO_PYPI = {
  fitz: 'PyMuPDF',
  pymupdf: 'PyMuPDF',
  pymupdf4llm: 'pymupdf4llm',
  cv2: 'opencv-python',
  PIL: 'Pillow',
  yaml: 'PyYAML',
  bs4: 'beautifulsoup4',
  docx: 'python-docx',
  pptx: 'python-pptx',
  sklearn: 'scikit-learn',
  skimage: 'scikit-image',
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodomex',
  OpenSSL: 'pyOpenSSL',
  jwt: 'PyJWT',
  dateutil: 'python-dateutil',
  dotenv: 'python-dotenv',
  magic: 'python-magic',
  git: 'GitPython',
  serial: 'pyserial',
  usb: 'pyusb',
  MySQLdb: 'mysqlclient',
  psycopg2: 'psycopg2-binary',
  pdfminer: 'pdfminer.six',
  camelot: 'camelot-py',
  tabula: 'tabula-py',
  win32com: 'pywin32',
  pythoncom: 'pywin32',
  pywintypes: 'pywin32',
  win32api: 'pywin32',
  win32gui: 'pywin32',
  win32con: 'pywin32',
   win32process: 'pywin32',
  AppKit: 'pyobjc-framework-Cocoa',
  Cocoa: 'pyobjc-framework-Cocoa',
  Foundation: 'pyobjc-framework-Cocoa',
  Quartz: 'pyobjc-framework-Quartz',
  objc: 'pyobjc-core',
  wx: 'wxPython',
  gi: 'PyGObject',
  attr: 'attrs',
  bidi: 'python-bidi',
  barcode: 'python-barcode',
  qrcode: 'qrcode',
  pptx_tools: 'python-pptx',
  bs4_builder: 'beautifulsoup4',
  googleapiclient: 'google-api-python-client',
  oss2: 'oss2',
  alibabacloud_tea_openapi: 'alibabacloud-tea-openapi',
  tencentcloud: 'tencentcloud-sdk-python',
  lark_oapi: 'lark-oapi'
};

// Known Python / NPM packages that wrap hidden system binaries or OS/GUI traps
export const KNOWN_PACKAGE_TRAPS = {
  // Python traps
  'pypi:pymupdf': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-only',
    reason: 'PyMuPDF (fitz) is AGPL-3.0 / Artifex proprietary commercial dual-licensed.'
  },
  'pypi:pymupdf4llm': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-only',
    reason: 'pymupdf4llm depends on PyMuPDF (AGPL-3.0).'
  },
  'pypi:pymupdf-layout': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-only',
    reason: 'pymupdf-layout is Artifex AGPL-3.0 / proprietary.'
  },
  'pypi:ghostscript': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-or-later',
    reason: 'Python bindings to AGPL Ghostscript.'
  },
  'pypi:pdftotext': {
    redline1: 'RED_BLOCKED',
    license: 'GPL-2.0-or-later',
    reason: 'Links against libpoppler (GPL-2.0/GPL-3.0).'
  },
  'pypi:pdf2image': {
    redline1: 'RED_BLOCKED',
    impliedBinary: 'pdftoppm',
    reason: 'pdf2image requires poppler-utils (pdftoppm/pdftocairo, GPL-2.0/GPL-3.0) at runtime.'
  },
  'pypi:pypandoc': {
    redline1: 'RED_BLOCKED',
    impliedBinary: 'pandoc',
    reason: 'pypandoc invokes pandoc binary (GPL-2.0-or-later) at runtime.'
  },
  'pypi:pypandoc-binary': {
    redline1: 'RED_BLOCKED',
    license: 'GPL-2.0-or-later',
    reason: 'Bundles GPL-2.0+ pandoc binary.'
  },
  'pypi:docx2pdf': {
    redline4: 'RED_BLOCKED',
    reason: 'docx2pdf requires local Microsoft Word on macOS (AppleScript/appscript) or Windows (COM/win32com); throws NotImplementedError on Linux.'
  },
  'pypi:xlwings': {
    redline4: 'RED_BLOCKED',
    reason: 'xlwings automation requires local desktop Microsoft Excel via AppleScript (macOS) or COM (Windows).'
  },
  'pypi:pywin32': {
    redline4: 'RED_BLOCKED',
    reason: 'Windows-only Win32/COM bindings; cannot run on Linux.'
  },
  'pypi:appscript': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only AppleEvent/AppleScript application bridge.'
  },
  'pypi:pyobjc': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only Objective-C / Cocoa bridge.'
  },
  'pypi:pyobjc-core': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only Objective-C / Cocoa bridge.'
  },
  'pypi:pyobjc-framework-cocoa': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only Cocoa GUI framework.'
  },
  'pypi:pyobjc-framework-quartz': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only Quartz GUI framework.'
  },
  'pypi:pyautogui': {
    redline4: 'RED_BLOCKED',
    reason: 'Requires desktop GUI display / X11 / macOS / Win32 cursor & screen control.'
  },
  'pypi:pynput': {
    redline4: 'RED_BLOCKED',
    reason: 'Requires desktop GUI keyboard/mouse hook (X11/macOS/Win32).'
  },
  'pypi:pyperclip': {
    redline4: 'FLAGGED',
    reason: 'System clipboard utility; fails on headless Linux without xclip/xsel/wl-clipboard display.'
  },
  // NPM traps
  'npm:electron': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop Electron GUI runtime incompatible with headless server capability.'
  },
  'npm:robotjs': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop GUI mouse/keyboard automation incompatible with headless Linux.'
  },
  'npm:@nut-tree/nut-js': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop GUI automation incompatible with headless Linux.'
  },
  'npm:node-mac-permissions': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only native TCC permissions addon.'
  },
  'npm:applescript': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only AppleScript execution library.'
  },
  'npm:run-applescript': {
    redline4: 'RED_BLOCKED',
    reason: 'macOS-only AppleScript execution library.'
  },
  'npm:active-win': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop active window inspector requiring GUI session.'
  },
  'npm:get-windows': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop window inspector requiring GUI session.'
  },
  'npm:screenshot-desktop': {
    redline4: 'RED_BLOCKED',
    reason: 'Desktop GUI screen capture library.'
  },
  'npm:pdf-poppler': {
    redline1: 'RED_BLOCKED',
    redline4: 'RED_BLOCKED',
    reason: 'Bundles macOS/Windows poppler GPL binaries and does not support Linux.'
  },
  'npm:ghostscript4js': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-or-later',
    reason: 'Wraps libgs / Ghostscript (AGPL-3.0+).'
  },
  'npm:ghostscript-node': {
    redline1: 'RED_BLOCKED',
    license: 'AGPL-3.0-or-later',
    reason: 'Invokes Ghostscript (AGPL-3.0+).'
  },
  'npm:node-unoconv': {
    redline1: 'RED_BLOCKED',
    redline4: 'RED_BLOCKED',
    reason: 'Wraps unoconv (GPL-2.0) and local LibreOffice suite.'
  },
  'npm:node-pdftotext': {
    redline1: 'RED_BLOCKED',
    license: 'GPL-2.0-or-later',
    reason: 'Invokes poppler pdftotext (GPL-2.0/GPL-3.0).'
  },
  'npm:node-pandoc': {
    redline1: 'RED_BLOCKED',
    license: 'GPL-2.0-or-later',
    reason: 'Invokes pandoc binary (GPL-2.0+).'
  },
  'npm:libreoffice-convert': {
    redline1: 'WEAK_COPYLEFT_FLAG',
    redline4: 'RED_BLOCKED',
    reason: 'Requires local LibreOffice desktop/office suite binary (soffice, MPL-2.0/LGPL-3.0); violates pure headless code library rule.'
  },
  'npm:@deepseek-ai/libreoffice-kit': {
    redline1: 'WEAK_COPYLEFT_FLAG',
    redline4: 'RED_BLOCKED',
    reason: 'Wraps LibreOffice / LOKit (MPL-2.0/LGPL-3.0) office suite binary rather than pure headless code libraries.'
  },
  'npm:@deepseek-ai/dsh-libreoffice-kit': {
    redline1: 'WEAK_COPYLEFT_FLAG',
    redline4: 'RED_BLOCKED',
    reason: 'Wraps LibreOffice / LOKit (MPL-2.0/LGPL-3.0) office suite binary rather than pure headless code libraries.'
  }
};

export const EXTERNAL_AUTH_SDK_PACKAGES = new Set([
  'lark-oapi',
  '@larksuiteoapi/node-sdk',
  'dingtalk-stream',
  'nodemailer',
  'imap',
  'imapflow',
  '@notionhq/client',
  '@slack/web-api',
  '@discordjs/rest',
  'discord.js',
  'openai',
  '@anthropic-ai/sdk',
  'googleapis',
  'google-api-python-client',
  'oss2',
  'boto3',
  '@aws-sdk/client-s3',
  'stripe',
  'twilio',
  'tencentcloud-sdk-python',
  'tencentcloud-sdk-nodejs',
  '@alicloud/openapi-client',
  'alibabacloud-tea-openapi',
  'feishu-sdk',
  'wechaty'
]);

export const STATEFUL_STORE_PACKAGES = new Set([
  'better-sqlite3',
  'sqlite3',
  'sql.js',
  'aiosqlite',
  'sqlalchemy',
  'duckdb',
  'lancedb',
  '@lancedb/lancedb',
  'chromadb',
  'faiss-cpu',
  'level',
  'classic-level',
  'rocksdb',
  'lowdb',
  'conf',
  'configstore',
  'keyv',
  'nedb'
]);

export const DETERMINISTIC_FILE_OR_COMPUTE_PACKAGES = new Set([
  'openpyxl',
  'python-docx',
  'python-pptx',
  'pypdf',
  'pypdfium2',
  'pdfplumber',
  'pdfminer.six',
  'reportlab',
  'pillow',
  'lxml',
  'pandas',
  'polars',
  'numpy',
  'scipy',
  'sympy',
  'scikit-learn',
  'exceljs',
  'jszip',
  'pdf-lib',
  'pdfjs-dist',
  'mammoth',
  'docx',
  'pptxgenjs',
  'papaparse',
  'fast-xml-parser',
  'cheerio',
  'sharp',
  'tesseract.js',
  'pytesseract',
  'ofd',
  'easyofd',
  'xml2js',
  'ajv',
  'zod',
  'acorn',
  'babel',
  '@babel/parser',
  'typescript',
  'tree-sitter',
  'web-tree-sitter'
]);

// Known System CLI Binaries -> License + Headless Linux Compatibility Mapping
// contextMode: 'any_exec' (unambiguous binary name) | 'strict_cmd' (short/common word, match only in explicit command position)
export const KNOWN_SYSTEM_BINARIES = {
  // === GPL / AGPL Blocked Binaries ===
  gs: {
    license: 'AGPL-3.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'ghostscript',
    contextMode: 'strict_cmd',
    note: 'Ghostscript is AGPL-3.0+.'
  },
  ghostscript: {
    license: 'AGPL-3.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'ghostscript',
    contextMode: 'any_exec',
    note: 'Ghostscript is AGPL-3.0+.'
  },
  pdftotext: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdftotext is GPL-2.0/GPL-3.0.'
  },
  pdftoppm: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdftoppm is GPL-2.0/GPL-3.0.'
  },
  pdftocairo: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdftocairo is GPL-2.0/GPL-3.0.'
  },
  pdfimages: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdfimages is GPL-2.0/GPL-3.0.'
  },
  pdfinfo: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdfinfo is GPL-2.0/GPL-3.0.'
  },
  pdftohtml: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdftohtml is GPL-2.0/GPL-3.0.'
  },
  pdfunite: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdfunite is GPL-2.0/GPL-3.0.'
  },
  pdfseparate: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'poppler-utils',
    contextMode: 'any_exec',
    note: 'Poppler pdfseparate is GPL-2.0/GPL-3.0.'
  },
  mutool: {
    license: 'AGPL-3.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'mupdf-tools',
    contextMode: 'any_exec',
    note: 'MuPDF mutool is AGPL-3.0+.'
  },
  pandoc: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'pandoc',
    contextMode: 'any_exec',
    note: 'Pandoc is GPL-2.0-or-later.'
  },
  'ebook-convert': {
    license: 'GPL-3.0-only',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'GUI_OR_XVFB',
    package: 'calibre',
    contextMode: 'any_exec',
    note: 'Calibre ebook-convert is GPL-3.0.'
  },
  antiword: {
    license: 'GPL-2.0-only',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'antiword',
    contextMode: 'any_exec',
    note: 'antiword is GPL-2.0.'
  },
  catdoc: {
    license: 'GPL-2.0-only',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'catdoc',
    contextMode: 'any_exec',
    note: 'catdoc is GPL-2.0.'
  },
  potrace: {
    license: 'GPL-2.0-or-later',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'potrace',
    contextMode: 'any_exec',
    note: 'potrace is GPL-2.0+.'
  },
  unrar: {
    license: 'Proprietary-unRAR',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'unrar',
    contextMode: 'strict_cmd',
    note: 'unrar uses proprietary RarLab license.'
  },

  // === Weak Copyleft / Heavy Office / Flagged System Binaries ===
  soffice: {
    license: 'MPL-2.0',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'HEAVY_OFFICE_SUITE',
    package: 'libreoffice',
    contextMode: 'any_exec',
    note: 'LibreOffice (MPL-2.0/LGPL-3.0); violates Redline 4 no-local-Office rule unless explicitly approved container.'
  },
  libreoffice: {
    license: 'MPL-2.0',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'HEAVY_OFFICE_SUITE',
    package: 'libreoffice',
    contextMode: 'any_exec',
    note: 'LibreOffice (MPL-2.0/LGPL-3.0); heavy local Office suite dependency.'
  },
  unoconv: {
    license: 'GPL-2.0-only',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'HEAVY_OFFICE_SUITE',
    package: 'unoconv',
    contextMode: 'any_exec',
    note: 'unoconv itself is GPL-2.0 and requires LibreOffice.'
  },
  unoserver: {
    license: 'MIT',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'HEAVY_OFFICE_SUITE',
    package: 'unoserver',
    contextMode: 'any_exec',
    note: 'unoserver (MIT) wraps LibreOffice (MPL-2.0/LGPL-3.0) local Office suite.'
  },
  wkhtmltopdf: {
    license: 'LGPL-3.0-only',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'wkhtmltopdf',
    contextMode: 'any_exec',
    note: 'wkhtmltopdf is LGPL-3.0 and archived/unmaintained.'
  },
  wkhtmltoimage: {
    license: 'LGPL-3.0-only',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'wkhtmltopdf',
    contextMode: 'any_exec',
    note: 'wkhtmltoimage is LGPL-3.0 and archived/unmaintained.'
  },
  ffmpeg: {
    license: 'LGPL-2.1-or-later',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'ffmpeg',
    contextMode: 'any_exec',
    note: 'FFmpeg is LGPL-2.1+ (or GPL-2.0+ if compiled with --enable-gpl / libx264 / libx265).'
  },
  ffprobe: {
    license: 'LGPL-2.1-or-later',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'ffmpeg',
    contextMode: 'any_exec',
    note: 'FFprobe is LGPL-2.1+ (or GPL-2.0+ if compiled with --enable-gpl).'
  },
  ocrmypdf: {
    license: 'MPL-2.0',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'OK',
    package: 'ocrmypdf',
    contextMode: 'any_exec',
    note: 'ocrmypdf (MPL-2.0) invokes Ghostscript (AGPL-3.0) at runtime.'
  },
  dot: {
    license: 'EPL-1.0',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'graphviz',
    contextMode: 'strict_cmd',
    note: 'Graphviz dot is EPL-1.0 / CPL-1.0.'
  },
  '7z': {
    license: 'LGPL-2.1-or-later',
    licenseCategory: 'WEAK_COPYLEFT_FLAG',
    linuxHeadless: 'OK',
    package: 'p7zip',
    contextMode: 'strict_cmd',
    note: '7-Zip is LGPL-2.1+ with proprietary unRAR restriction.'
  },

  // === Permissive Headless Linux Binaries ===
  tesseract: {
    license: 'Apache-2.0',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'tesseract-ocr',
    contextMode: 'any_exec',
    note: 'Tesseract OCR is Apache-2.0.'
  },
  qpdf: {
    license: 'Apache-2.0',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'qpdf',
    contextMode: 'any_exec',
    note: 'qpdf is Apache-2.0.'
  },
  pdfcpu: {
    license: 'Apache-2.0',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'pdfcpu',
    contextMode: 'any_exec',
    note: 'pdfcpu is Apache-2.0.'
  },
  typst: {
    license: 'Apache-2.0',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'typst',
    contextMode: 'any_exec',
    note: 'Typst CLI is Apache-2.0.'
  },
  magick: {
    license: 'ImageMagick',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'imagemagick',
    contextMode: 'strict_cmd',
    note: 'ImageMagick (Apache-2.0 compatible; beware Ghostscript delegate if rendering PDF).'
  },
  jq: {
    license: 'MIT',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'jq',
    contextMode: 'strict_cmd',
    note: 'jq is MIT.'
  },
  rg: {
    license: 'MIT',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'OK',
    package: 'ripgrep',
    contextMode: 'strict_cmd',
    note: 'ripgrep is MIT OR Unlicense.'
  },

  // === macOS / Windows / Desktop GUI Blocked Binaries (Redline 4) ===
  osascript: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS AppleScript runner; cannot run on Linux.'
  },
  screencapture: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS GUI screencapture utility; cannot run on headless Linux.'
  },
  pbcopy: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS pasteboard utility.'
  },
  pbpaste: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS pasteboard utility.'
  },
  sips: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'strict_cmd',
    note: 'macOS Scriptable Image Processing System.'
  },
  mdfind: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS Spotlight search CLI.'
  },
  afplay: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'strict_cmd',
    note: 'macOS audio player CLI.'
  },
  qlmanage: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS',
    contextMode: 'any_exec',
    note: 'macOS QuickLook manager.'
  },
  xcrun: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS-Xcode',
    contextMode: 'any_exec',
    note: 'macOS Xcode toolchain runner.'
  },
  xcodebuild: {
    license: 'Proprietary-Apple',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'MACOS_ONLY',
    package: 'macOS-Xcode',
    contextMode: 'any_exec',
    note: 'macOS Xcode build tool.'
  },
  powershell: {
    license: 'MIT',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'WINDOWS_ONLY',
    package: 'Windows-PowerShell',
    contextMode: 'any_exec',
    note: 'Windows PowerShell script invocation.'
  },
  'powershell.exe': {
    license: 'Proprietary-Microsoft',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'WINDOWS_ONLY',
    package: 'Windows',
    contextMode: 'any_exec',
    note: 'Windows PowerShell executable.'
  },
  'cmd.exe': {
    license: 'Proprietary-Microsoft',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'WINDOWS_ONLY',
    package: 'Windows',
    contextMode: 'any_exec',
    note: 'Windows cmd.exe shell.'
  },
  xdotool: {
    license: 'BSD-3-Clause',
    licenseCategory: 'GREEN_PERMISSIVE',
    linuxHeadless: 'GUI_REQUIRED',
    package: 'xdotool',
    contextMode: 'any_exec',
    note: 'Requires X11 GUI display; incompatible with headless Linux server.'
  },
  wmctrl: {
    license: 'GPL-2.0-only',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'GUI_REQUIRED',
    package: 'wmctrl',
    contextMode: 'any_exec',
    note: 'Requires X11 window manager and is GPL-2.0.'
  },
  wps: {
    license: 'Proprietary-Kingsoft',
    licenseCategory: 'RED_BLOCKED',
    linuxHeadless: 'HEAVY_OFFICE_SUITE',
    package: 'wps-office',
    contextMode: 'strict_cmd',
    note: 'Local WPS Office proprietary desktop suite prohibited by Redline 1 & 4.'
  }
};

export const TELEMETRY_SDK_NAMES = new Set([
  'posthog',
  'posthog-node',
  'posthog-js',
  'mixpanel',
  'mixpanel-browser',
  '@amplitude/analytics-node',
  '@amplitude/node',
  '@segment/analytics-node',
  'analytics-node',
  'applicationinsights',
  '@sentry/node',
  '@sentry/browser',
  'universal-analytics',
  'umami'
]);
