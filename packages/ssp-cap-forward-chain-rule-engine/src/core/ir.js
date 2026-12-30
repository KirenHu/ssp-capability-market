/* ============================================================
 * SymbAI 2.0 · 规则 IR（UMD）
 * 浏览器：window.SymbAI_IR ｜ Node：module.exports
 *
 * 职责（契约：架构设计 §4.3 / §4.5）：
 *   1. 规范化：v1/v2 逻辑组与数据表 → 稳定字段顺序的 v2 结构（兼容读 v1）；
 *   2. 两库边界校验：E_L001/E_L002/E_L003/E_L004/W_L001/E_D001；
 *   3. 动作联合类型编译：atom / assign / arith / grade / iterate
 *      → 引擎可执行 [{atom_id, params, output}]；
 *      自定义原子 id 确定性生成 custom_<type>_<rule_id>_<actionIndex>（actionIndex 从 1 起），
 *      同时保留 Python 代码在 atoms[id].code，供人工审阅；
 *   4. 原子组装：171 内置原子（引擎/atoms.js）+ 自定义原子；
 *   5. 运行：runRecord 单记录前向链、runTable 整表（同步，含真实 SHA-256）；
 *   6. 导出：字段顺序固定的 2 空格 JSON（供人工审阅与哈希复核）。
 *
 * 依赖：引擎/chain_engine.js（window.ForwardChainEngine），须先于本文件加载。
 * 约定：normalize 绝不注入会变化的 timestamp（缺省空串），保证同输入规范化幂等、
 *       两遍导出逐字节相同；只有 emptyLogicGroup/emptyDataTable 使用当前时间。
 * ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.SymbAI_IR = factory(root);
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  var VERSION = '2.0.0';
  var SCHEMA_LOGIC = 'SymbAI.LogicGroup/v2';
  var SCHEMA_DATA = 'SymbAI.DataTable/v2';

  /* ============================================================
   * 一、通用工具
   * ============================================================ */
  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }
  function hasOwn(o, k) {
    return Object.prototype.hasOwnProperty.call(o, k);
  }
  function deepClone(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) {
      var arr = [];
      for (var i = 0; i < v.length; i++) arr.push(deepClone(v[i]));
      return arr;
    }
    var o = {};
    var keys = Object.keys(v);
    for (var j = 0; j < keys.length; j++) o[keys[j]] = deepClone(v[keys[j]]);
    return o;
  }
  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }
  /* 本地 ISO 时间，形如 2026-11-05T00:30:00+08:00（与契约示例一致，不用 UTC Z） */
  function nowISO(d) {
    d = d || new Date();
    var off = -d.getTimezoneOffset();
    var sign = off >= 0 ? '+' : '-';
    var ah = Math.floor(Math.abs(off) / 60);
    var am = Math.abs(off) % 60;
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) +
      sign + pad2(ah) + ':' + pad2(am);
  }
  /* 把 src 中不在 known 里的键（未知字段）按原顺序补充到 dst 尾部；不覆盖已存在的键 */
  function copyUnknown(dst, src, known) {
    if (!isPlainObject(src)) return dst;
    var keys = Object.keys(src);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (known.indexOf(k) >= 0) continue;
      if (hasOwn(dst, k)) continue;
      dst[k] = deepClone(src[k]);
    }
    return dst;
  }

  /* ============================================================
   * 二、稳定字符串哈希（纯 JS 同步 SHA-256，≤100 行）
   * 用途：runTable.logic_sha256；可用 node crypto 独立复核
   *       crypto.createHash('sha256').update(SymbAI_IR.canonicalString(lg)).digest('hex')
   * ============================================================ */
  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }
  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) { out.push(c); }
      else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
          out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          i++;
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else if (c >= 0xd800 && c <= 0xdfff) {
        out.push(0xef, 0xbf, 0xbd);
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }
  function sha256Bytes(bytes) {
    var len = bytes.length;
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var total = ((len + 9 + 63) >> 6) << 6;
    var buf = new Array(total);
    var i;
    for (i = 0; i < len; i++) buf[i] = bytes[i] & 0xff;
    buf[len] = 0x80;
    for (i = len + 1; i < total; i++) buf[i] = 0;
    var bitHi = Math.floor(len / 536870912); // len*8 / 2^32
    var bitLo = (len * 8) >>> 0;
    buf[total - 8] = (bitHi >>> 24) & 0xff;
    buf[total - 7] = (bitHi >>> 16) & 0xff;
    buf[total - 6] = (bitHi >>> 8) & 0xff;
    buf[total - 5] = bitHi & 0xff;
    buf[total - 4] = (bitLo >>> 24) & 0xff;
    buf[total - 3] = (bitLo >>> 16) & 0xff;
    buf[total - 2] = (bitLo >>> 8) & 0xff;
    buf[total - 1] = bitLo & 0xff;
    var w = new Array(64);
    for (var off = 0; off < total; off += 64) {
      for (i = 0; i < 16; i++) {
        w[i] = ((buf[off + i * 4] << 24) | (buf[off + i * 4 + 1] << 16) | (buf[off + i * 4 + 2] << 8) | buf[off + i * 4 + 3]) | 0;
      }
      for (i = 16; i < 64; i++) {
        var s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) | 0;
        var s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) | 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) | 0;
        var ch = ((e & f) ^ (~e & g)) | 0;
        var t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
        var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) | 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) | 0;
        var t2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0;
      h[1] = (h[1] + b) | 0;
      h[2] = (h[2] + c) | 0;
      h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0;
      h[5] = (h[5] + f) | 0;
      h[6] = (h[6] + g) | 0;
      h[7] = (h[7] + hh) | 0;
    }
    var hex = '';
    for (i = 0; i < 8; i++) hex += ('00000000' + (h[i] >>> 0).toString(16)).slice(-8);
    return hex;
  }
  function sha256Hex(input) {
    var bytes = typeof input === 'string' ? utf8Bytes(input) : input;
    return sha256Bytes(bytes);
  }

  /* ============================================================
   * 三、依赖：引擎与 171 内置原子
   * ============================================================ */
  function engineAPI() {
    var e = root.ForwardChainEngine;
    if (!e && root.window && root.window.ForwardChainEngine) e = root.window.ForwardChainEngine;
    if (!e && typeof globalThis !== 'undefined' && globalThis.ForwardChainEngine) e = globalThis.ForwardChainEngine;
    if (!e) throw new Error('缺少 ForwardChainEngine：请先加载 引擎/chain_engine.js，再加载 引擎/ir.js');
    return e;
  }
  function atomsArray() {
    var arr = root.__ATOMS__;
    if (!Array.isArray(arr) && root.window && Array.isArray(root.window.__ATOMS__)) arr = root.window.__ATOMS__;
    if (!Array.isArray(arr) && typeof globalThis !== 'undefined' && Array.isArray(globalThis.__ATOMS__)) arr = globalThis.__ATOMS__;
    return Array.isArray(arr) ? arr : null;
  }
  var _builtinCache = null;
  function getBuiltinAtoms() {
    var arr = atomsArray();
    if (!arr) return {};
    if (!_builtinCache || _builtinCache.src !== arr || _builtinCache.size !== arr.length) {
      var map = {};
      for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].id) map[arr[i].id] = arr[i];
      _builtinCache = { src: arr, size: arr.length, map: map };
    }
    return _builtinCache.map;
  }
  function getBuiltinAtomList() {
    var arr = atomsArray();
    return arr ? arr.slice() : [];
  }

  /* ============================================================
   * 四、字段名 / Python 字面量工具
   * ============================================================ */
  var STATE_REF_RE = /^state\s*(?:\[\s*(['"])([\s\S]*?)\1\s*\]|\.\s*([A-Za-z_$][\w$]*))$/;
  /* 'state["x"]' / "state['x']" / 'state.x' / 'x' → 'x' */
  function extractFieldName(raw) {
    if (raw === null || raw === undefined) return '';
    var s = String(raw).trim();
    var m = s.match(STATE_REF_RE);
    if (m) return m[2] !== undefined ? m[2] : m[3];
    return s;
  }
  /* 模仿引擎 pyLiteral：把 Python 字面量文本转成 JS 值；非字面量原样返回 */
  function pyValueFromText(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'string') return raw;
    var s = raw.trim();
    if (s === 'True' || s === 'true') return true;
    if (s === 'False' || s === 'false') return false;
    if (s === 'None' || s === 'null' || s === '') return null;
    if (/^[+-]?\d+$/.test(s)) return parseInt(s, 10);
    if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(s)) return parseFloat(s);
    if ((s.charAt(0) === "'" && s.charAt(s.length - 1) === "'") ||
        (s.charAt(0) === '"' && s.charAt(s.length - 1) === '"')) {
      return s.slice(1, -1);
    }
    if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') {
      try { return JSON.parse(s); } catch (e) { /* fallthrough */ }
    }
    if (s.charAt(0) === '{' && s.charAt(s.length - 1) === '}') {
      try { return JSON.parse(s.replace(/'/g, '"')); } catch (e2) { /* fallthrough */ }
    }
    return s;
  }
  /* 把动作里的值生成可嵌入自定义原子 JS 的表达式（数字/布尔/null/字符串/state 字段引用） */
  function jsLiteral(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    if (typeof v === 'number') return isFinite(v) ? String(v) : 'null';
    if (typeof v === 'object') return JSON.stringify(deepClone(v));
    var s = String(v).trim();
    var m = s.match(STATE_REF_RE);
    if (m) return 'state[' + JSON.stringify(m[2] !== undefined ? m[2] : m[3]) + ']';
    var py = pyValueFromText(s);
    if (py === true) return 'true';
    if (py === false) return 'false';
    if (py === null) return 'null';
    if (typeof py === 'number') return String(py);
    return JSON.stringify(String(py));
  }
  /* 生成 Python 风格代码字符串（仅作 atoms[id].code 审阅用，不执行） */
  function pyLiteralText(v) {
    if (typeof v === 'number') return String(v);
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (v === null || v === undefined) return 'None';
    if (typeof v === 'string') {
      var m = String(v).trim().match(STATE_REF_RE);
      if (m) return 'state[' + JSON.stringify(m[2] !== undefined ? m[2] : m[3]) + ']';
      return JSON.stringify(String(v));
    }
    return JSON.stringify(v);
  }

  /* ============================================================
   * 五、v1 Python 代码 → JS port（尽力转换；转换不了标 unsupported）
   * 仅支持简单子集：state['x'] = 字面量/表达式、state.x = ...、x = ...、del state['x']
   * ============================================================ */
  function splitPythonStatements(code) {
    var out = [];
    var cur = '';
    var quote = null;
    var src = String(code || '').replace(/\r\n?/g, '\n');
    for (var i = 0; i < src.length; i++) {
      var ch = src.charAt(i);
      if (quote) {
        cur += ch;
        if (ch === '\\' && i + 1 < src.length) { cur += src.charAt(++i); continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
      if (ch === '#') {
        while (i < src.length && src.charAt(i) !== '\n') i++;
        cur += '\n';
        continue;
      }
      if (ch === '\n' || ch === ';') {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }
  function isSafeJsExpr(expr) {
    try {
      new Function('state', 'helpers', 'return (' + expr + ');');
      return true;
    } catch (e) {
      return false;
    }
  }
  /* Python 表达式子集 → JS 表达式；不支持的结构返回 null（宁可不转，不误转） */
  function pyExprToJs(raw) {
    var s = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!s) return null;
    if (/\/\/|\*\*|\blambda\b|\bdef\b|->|:=|\bif\b|\belse\b|\bfor\b|\bwhile\b|\bimport\b|\bfrom\b|\bclass\b|\btry\b|\bexcept\b|\bwith\b|\breturn\b/.test(s)) return null;
    if (/%[sd%]/.test(s)) return null;
    var out = s;
    // state.get('x'[, 默认值]) → 三元表达式
    out = out.replace(/state\.get\(\s*(['"])([\s\S]*?)\1\s*(?:,\s*([^()]*))?\)/g, function (_, q, k, d) {
      var def = (d === undefined || d === null || String(d).trim() === '') ? 'null' : String(d).trim();
      return '((' + q + k + q + ' in state) ? state[' + q + k + q + '] : (' + def + '))';
    });
    // 字面量
    out = out.replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null');
    // 身份比较
    out = out.replace(/\bis\s+not\b/g, '!==').replace(/\bis\b/g, '===');
    // 成员测试：语义差异大，拒绝转换
    if (/\bnot\s+in\b|\bin\b/.test(out)) return null;
    // 逻辑运算
    out = out.replace(/\bnot\b/g, '!').replace(/\band\b/g, '&&').replace(/\bor\b/g, '||');
    // 相等比较（先 == 再 !=，避免把 !== 再次改写）
    out = out.replace(/==/g, '===').replace(/!=/g, '!==');
    // 内置函数 → helpers.xxx（execAtom direct 会把 helpers 注入作用域）
    out = out.replace(/(^|[^\w$.])(len|abs|min|max|sum|round|str|int|float|bool|sorted|list|tuple|dict|set|any|all|isinstance|type|range|enumerate|zip)\s*\(/g, '$1helpers.$2(');
    if (!isSafeJsExpr(out)) return null;
    return out;
  }
  function translatePyStmt(stmt) {
    var s = String(stmt || '').trim();
    if (!s) return null;
    var m;
    // state['x'] [+-*/%]= expr
    m = s.match(/^state\s*\[\s*(['"])([\s\S]*?)\1\s*\]\s*([+\-*/%])?=\s*([\s\S]+)$/);
    if (m) {
      var expr = pyExprToJs(m[4]);
      if (expr === null) return null;
      return { js: 'state[' + JSON.stringify(m[2]) + '] ' + (m[3] || '=') + ' (' + expr + ');', writes: [m[2]] };
    }
    // state.x [+-*/%]= expr
    m = s.match(/^state\s*\.\s*([A-Za-z_$][\w$]*)\s*([+\-*/%])?=\s*([\s\S]+)$/);
    if (m) {
      var expr2 = pyExprToJs(m[3]);
      if (expr2 === null) return null;
      return { js: 'state.' + m[1] + ' ' + (m[2] || '=') + ' (' + expr2 + ');', writes: [m[1]] };
    }
    // del state['x']
    m = s.match(/^del\s+state\s*\[\s*(['"])([\s\S]*?)\1\s*\]$/);
    if (m) return { js: 'delete state[' + JSON.stringify(m[2]) + '];', writes: [m[2]] };
    // 普通局部变量赋值 x = expr
    m = s.match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
    if (m && !/^(if|for|while|def|class|return|import|from|print|elif|else|with|try|except|raise|pass|break|continue|del|assert|global)$/.test(m[1])) {
      if (/^(if|for|while|def|class|return|import|from|print|elif|else|with|try|except|raise|pass|break|continue)\b/.test(m[2])) return null;
      var expr3 = pyExprToJs(m[2]);
      if (expr3 === null) return null;
      return { js: 'var ' + m[1] + ' = (' + expr3 + ');', writes: [] };
    }
    return null;
  }
  function makePortFromPython(code) {
    var stmts = splitPythonStatements(code);
    var jsLines = [];
    var writes = [];
    var ok = true;
    for (var i = 0; i < stmts.length; i++) {
      var st = translatePyStmt(stmts[i]);
      if (!st) { ok = false; break; }
      jsLines.push(st.js);
      for (var w = 0; w < st.writes.length; w++) {
        if (writes.indexOf(st.writes[w]) < 0) writes.push(st.writes[w]);
      }
    }
    if (!ok || !stmts.length) {
      return {
        kind: 'unsupported',
        state_writes: [],
        js: '',
        note: 'v1 自定义 Python 代码无法安全自动转换（已保留原 code 供人工审阅）；请在 2.0 人工模式中重建该动作'
      };
    }
    var body = jsLines.join('\n');
    try {
      new Function('state', 'helpers', 'inputs', body);
    } catch (e) {
      return { kind: 'unsupported', state_writes: [], js: '', note: '自动转换后的 JS 语法校验失败：' + e.message };
    }
    return { kind: 'direct', state_writes: writes, js: body };
  }

  /* ============================================================
   * 六、动作联合类型规范化
   * ============================================================ */
  var OP_ALIAS = {
    '+': '+', '-': '-', '*': '*', '/': '/',
    '＋': '+', '－': '-', '—': '-', '×': '*', '÷': '/',
    '加': '+', '减': '-', '乘': '*', '除': '/'
  };
  function normalizeOp(op, dft) {
    var s = String(op === undefined || op === null ? '' : op).trim();
    if (!s) return dft || '+';
    return OP_ALIAS[s] || dft || '+';
  }
  var CMP_ALIAS = {
    '>': '>', '>=': '>=', '≥': '>=', '==': '==', '=': '==', '!=': '!=', '≠': '!=',
    '<': '<', '<=': '<=', '≤': '<=',
    '大于': '>', '大于等于': '>=', '不小于': '>=', '等于': '==', '不等于': '!=',
    '小于': '<', '小于等于': '<=', '不大于': '<=',
    'in': 'in', 'not in': 'not in', 'is': 'is', 'is not': 'is not',
    '有': 'in', '无': 'not in'
  };
  function normalizeCmp(op, dft) {
    var s = String(op === undefined || op === null ? '' : op).trim();
    if (CMP_ALIAS[s]) return CMP_ALIAS[s];
    if (CMP_ALIAS[s.toLowerCase()]) return CMP_ALIAS[s.toLowerCase()];
    return dft || '==';
  }
  var ACTION_KNOWN = [
    'type', 'atom_id', 'id', 'atom', 'params', 'output', 'value', 'terms',
    'field', 'boundaries', 'default_label', 'list_field', 'match_field', 'match_op', 'match_value'
  ];
  function normalizeAssignValue(v) {
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (v === null || v === undefined) return 'None';
    if (typeof v === 'number') return String(v);
    return String(v);
  }
  function normalizeTerms(terms) {
    if (!Array.isArray(terms)) return [];
    var out = [];
    for (var i = 0; i < terms.length; i++) {
      var t = terms[i];
      if (typeof t === 'number' || typeof t === 'boolean') { out.push({ kind: 'value', value: t }); continue; }
      if (typeof t === 'string') { out.push({ kind: 'value', value: pyValueFromText(t) }); continue; }
      if (!isPlainObject(t)) continue;
      var kind = t.kind === 'field' ? 'field' : 'value';
      out.push({ kind: kind, value: t.value, op: i === 0 ? undefined : normalizeOp(t.op) });
    }
    return out;
  }
  function normalizeBoundaries(bs) {
    if (!Array.isArray(bs)) return [];
    var out = [];
    for (var i = 0; i < bs.length; i++) {
      var b = bs[i];
      if (!isPlainObject(b)) continue;
      var gte = typeof b.gte === 'number' ? b.gte : Number(b.gte);
      if (!isFinite(gte)) continue;
      out.push({ gte: gte, label: b.label === undefined || b.label === null ? '' : String(b.label) });
    }
    return out;
  }
  function normalizeAction(a) {
    if (typeof a === 'string') return { type: 'atom', atom_id: a, params: {} };
    if (!isPlainObject(a)) return { type: 'atom', atom_id: '', params: {} };
    var type = a.type !== undefined && a.type !== null && String(a.type) !== '' ? String(a.type) : 'atom';
    var out;
    if (type === 'assign') {
      out = { type: 'assign', output: extractFieldName(a.output), value: normalizeAssignValue(a.value) };
    } else if (type === 'arith') {
      out = { type: 'arith', output: extractFieldName(a.output), terms: normalizeTerms(a.terms) };
    } else if (type === 'grade') {
      out = {
        type: 'grade',
        field: extractFieldName(a.field),
        output: extractFieldName(a.output),
        boundaries: normalizeBoundaries(a.boundaries),
        default_label: a.default_label === undefined || a.default_label === null ? '' : String(a.default_label)
      };
    } else if (type === 'iterate') {
      out = {
        type: 'iterate',
        list_field: extractFieldName(a.list_field),
        match_field: extractFieldName(a.match_field),
        match_op: normalizeCmp(a.match_op),
        match_value: a.match_value === undefined ? null : a.match_value,
        output: extractFieldName(a.output)
      };
    } else {
      type = 'atom';
      out = {
        type: 'atom',
        atom_id: String(a.atom_id || a.id || a.atom || ''),
        params: isPlainObject(a.params) ? deepClone(a.params) : {}
      };
      if (a.output !== undefined && a.output !== null && String(a.output) !== '') {
        out.output = extractFieldName(a.output);
      }
    }
    copyUnknown(out, a, ACTION_KNOWN);
    return out;
  }
  function normalizeRuleActions(r) {
    var list = [];
    var srcList = null;
    if (Array.isArray(r.actions) && r.actions.length) srcList = r.actions;
    else if (Array.isArray(r.action) && r.action.length) srcList = r.action;
    if (srcList) {
      for (var i = 0; i < srcList.length; i++) list.push(normalizeAction(srcList[i]));
      return list;
    }
    // v1：action 为逗号分隔字符串，params/output 为整条规则级缺省
    if (typeof r.action === 'string' && r.action.trim()) {
      var ids = r.action.split(',');
      for (var j = 0; j < ids.length; j++) {
        var id = ids[j].trim();
        if (!id) continue;
        var act = {
          type: 'atom',
          atom_id: id,
          params: isPlainObject(r.params) ? deepClone(r.params) : {}
        };
        if (r.output !== undefined && r.output !== null && String(r.output) !== '') {
          act.output = extractFieldName(r.output);
        }
        list.push(act);
      }
    }
    return list;
  }
  /* 自定义原子 id 必须确定性生成：custom_<type>_<rule_id>_<actionIndex>（actionIndex 从 1 起） */
  function customAtomId(type, ruleId, actionIndex) {
    return 'custom_' + type + '_' + ruleId + '_' + actionIndex;
  }

  /* ============================================================
   * 七、自定义原子（arith / grade / iterate）生成
   * ============================================================ */
  function termJs(t) {
    if (!t) return '0';
    if (t.kind === 'field') return 'state[' + JSON.stringify(extractFieldName(t.value)) + ']';
    return jsLiteral(t.value);
  }
  function termPy(t) {
    if (!t) return '0';
    if (t.kind === 'field') return 'state[' + JSON.stringify(extractFieldName(t.value)) + ']';
    return pyLiteralText(t.value);
  }
  /* ⑤加减乘除：左折叠（term[0] 为初值，term[i].op 作用于 acc 与 term[i]） */
  function buildArith(act) {
    var output = extractFieldName(act.output) || 'result';
    var terms = act.terms && act.terms.length ? act.terms : [{ kind: 'value', value: 0 }];
    var js = [];
    js.push('var __irAcc = ' + termJs(terms[0]) + ';');
    var pyParts = [termPy(terms[0])];
    for (var i = 1; i < terms.length; i++) {
      var op = normalizeOp(terms[i].op, '+');
      js.push('__irAcc = (__irAcc) ' + op + ' (' + termJs(terms[i]) + ');');
      pyParts.push(op + ' ' + termPy(terms[i]));
    }
    js.push('state[' + JSON.stringify(output) + '] = __irAcc;');
    return {
      code: 'state[' + JSON.stringify(output) + '] = ' + pyParts.join(' '),
      port: { kind: 'direct', state_writes: [output], js: js.join('\n') },
      note: '⑤算术：由人工模式 arith 动作生成（左折叠，term[0] 不带运算）'
    };
  }
  /* ⑥分等级：按 gte 降序取第一个满足的 label，否则 default_label */
  function buildGrade(act) {
    var field = extractFieldName(act.field) || 'value';
    var output = extractFieldName(act.output) || 'grade';
    var bounds = (act.boundaries || []).slice().sort(function (a, b) { return Number(b.gte) - Number(a.gte); });
    var dft = act.default_label === undefined || act.default_label === null ? '' : String(act.default_label);
    var js = [];
    js.push('var __irV = state[' + JSON.stringify(field) + '];');
    js.push('var __irOut = ' + JSON.stringify(dft) + ';');
    for (var i = 0; i < bounds.length; i++) {
      var kw = i === 0 ? 'if' : 'else if';
      js.push(kw + ' (__irV >= ' + Number(bounds[i].gte) + ') { __irOut = ' + JSON.stringify(String(bounds[i].label)) + '; }');
    }
    js.push('state[' + JSON.stringify(output) + '] = __irOut;');
    // Python 侧审阅代码（从低到高覆盖，语义等价）
    var py = ['state[' + JSON.stringify(output) + '] = ' + pyLiteralText(dft)];
    for (var j = bounds.length - 1; j >= 0; j--) {
      py = ['if state[' + JSON.stringify(field) + '] >= ' + Number(bounds[j].gte) + ': state[' + JSON.stringify(output) + '] = ' + pyLiteralText(String(bounds[j].label))].concat(py);
    }
    return {
      code: py.join('\n'),
      port: { kind: 'direct', state_writes: [output], js: js.join('\n') },
      note: '⑥分等级：由人工模式 grade 动作生成（按 gte 降序匹配）'
    };
  }
  /* ⑦遍历列表筛选：输出符合条件的记录数组 */
  function buildIterate(act) {
    var listField = extractFieldName(act.list_field) || 'list';
    var matchField = extractFieldName(act.match_field) || '';
    var output = extractFieldName(act.output) || 'matched';
    var op = normalizeCmp(act.match_op, '==');
    var js = [];
    js.push('var __irList = state[' + JSON.stringify(listField) + '];');
    js.push('if (!__irList || typeof __irList.length !== "number") { __irList = []; }');
    js.push('var __irOp = ' + JSON.stringify(op) + ';');
    js.push('var __irOut = [];');
    js.push('function __irCmp(a, b) {');
    js.push('  switch (__irOp) {');
    js.push('    case "==": return a == b;');
    js.push('    case "!=": return a != b;');
    js.push('    case ">": return a > b;');
    js.push('    case "<": return a < b;');
    js.push('    case ">=": return a >= b;');
    js.push('    case "<=": return a <= b;');
    js.push('    case "is": return a === b;');
    js.push('    case "is not": return a !== b;');
    js.push('    case "in": return Array.isArray(b) ? b.some(function (x) { return x == a; }) : (typeof b === "string" ? String(a).indexOf(b) >= 0 : false);');
    js.push('    case "not in": return !(Array.isArray(b) ? b.some(function (x) { return x == a; }) : (typeof b === "string" ? String(a).indexOf(b) >= 0 : false));');
    js.push('    default: return false;');
    js.push('  }');
    js.push('}');
    js.push('for (var __irI = 0; __irI < __irList.length; __irI++) {');
    js.push('  var __irRec = __irList[__irI];');
    js.push('  var __irVal = (__irRec && typeof __irRec === "object" && !Array.isArray(__irRec)) ? __irRec[' + JSON.stringify(matchField) + '] : __irRec;');
    js.push('  if (__irCmp(__irVal, ' + jsLiteral(act.match_value) + ')) { __irOut.push(__irRec); }');
    js.push('}');
    js.push('state[' + JSON.stringify(output) + '] = __irOut;');
    var pyOp = op === '==' ? '==' : op;
    var py = 'state[' + JSON.stringify(output) + '] = [__r for __r in state[' + JSON.stringify(listField) +
      '] if __r[' + JSON.stringify(matchField) + '] ' + pyOp + ' ' + pyLiteralText(act.match_value) + ']';
    return {
      code: py,
      port: { kind: 'direct', state_writes: [output], js: js.join('\n') },
      note: '⑦遍历筛选：由人工模式 iterate 动作生成'
    };
  }
  function buildCustomAtom(act, rule, actionIndex, id) {
    var gen;
    if (act.type === 'arith') gen = buildArith(act);
    else if (act.type === 'grade') gen = buildGrade(act);
    else if (act.type === 'iterate') gen = buildIterate(act);
    else gen = { code: '', port: { kind: 'unsupported', state_writes: [], js: '' }, note: '未知动作类型：' + act.type };
    // 字段顺序固定：format, code, port, note（契约 §4.1 示例）
    return { format: 'python', code: gen.code, port: gen.port, note: gen.note };
  }
  /* v1/v2 自定义原子定义 → {format, code, port, note}（保留 port 优先，其次 js/code 自动转换） */
  function atomDefToPort(id, def) {
    var out = {};
    if (typeof def === 'string') {
      out.format = 'python';
      out.code = def;
      out.port = makePortFromPython(def);
      out.note = 'v1 自定义代码（自动迁移）';
      return out;
    }
    var src = isPlainObject(def) ? def : {};
    out.format = src.format !== undefined && src.format !== null && String(src.format) !== '' ? String(src.format) : 'python';
    out.code = src.code === undefined || src.code === null ? '' : String(src.code);
    var port;
    if (isPlainObject(src.port) && (src.port.kind || src.port.js)) {
      port = deepClone(src.port);
    } else if (typeof src.js === 'string') {
      port = {
        kind: 'direct',
        state_writes: Array.isArray(src.state_writes) ? deepClone(src.state_writes) : ['*'],
        js: src.js
      };
    } else if (out.code) {
      port = makePortFromPython(out.code);
    } else {
      port = { kind: 'unsupported', state_writes: [], js: '' };
    }
    var orderedPort = {};
    orderedPort.kind = port.kind || 'direct';
    if (port.inputs !== undefined) orderedPort.inputs = deepClone(port.inputs);
    orderedPort.state_writes = Array.isArray(port.state_writes) ? deepClone(port.state_writes) : [];
    if (port.js !== undefined) orderedPort.js = String(port.js);
    if (port.target !== undefined) orderedPort.target = port.target;
    if (port.template !== undefined) orderedPort.template = port.template;
    copyUnknown(orderedPort, port, ['kind', 'inputs', 'state_writes', 'js', 'target', 'template', 'note']);
    out.port = orderedPort;
    out.note = src.note === undefined || src.note === null ? '' : String(src.note);
    copyUnknown(out, src, ['format', 'code', 'port', 'note', 'js', 'state_writes']);
    return out;
  }
  function collectActionAtomRefs(rules) {
    var refs = [];
    for (var i = 0; i < rules.length; i++) {
      var acts = rules[i].actions || [];
      for (var j = 0; j < acts.length; j++) {
        var a = acts[j];
        if (a.type === 'atom' && a.atom_id && refs.indexOf(a.atom_id) < 0) refs.push(a.atom_id);
      }
    }
    return refs;
  }
  /* 生成 lg.atoms：引用的自定义原子（v1/v2 定义）+ 由 arith/grade/iterate 动作确定性生成的原子。
   * 注意：assign 编译为内置 dict_04，不生成自定义原子。 */
  function buildCustomAtoms(rules, rawAtoms) {
    var out = {};
    var srcAtoms = isPlainObject(rawAtoms) ? rawAtoms : {};
    var refs = collectActionAtomRefs(rules);
    for (var i = 0; i < refs.length; i++) {
      var id = refs[i];
      if (hasOwn(srcAtoms, id)) out[id] = atomDefToPort(id, srcAtoms[id]);
    }
    for (var r = 0; r < rules.length; r++) {
      var acts = rules[r].actions || [];
      for (var j = 0; j < acts.length; j++) {
        var act = acts[j];
        if (act.type !== 'arith' && act.type !== 'grade' && act.type !== 'iterate') continue;
        var cid = customAtomId(act.type, rules[r].rule_id, j + 1);
        out[cid] = buildCustomAtom(act, rules[r], j, cid);
      }
    }
    return out;
  }

  /* ============================================================
   * 八、逻辑组规范化（v1 → v2）
   * ============================================================ */
  var LOGIC_KNOWN = ['$schema', 'schema_version', 'logic_group', 'title', 'description', 'mode', 'meta', 'rules', 'atoms'];
  var LOGIC_LEGACY = ['逻辑组', '逻辑说明', '格式'];
  var LOGIC_META_KNOWN = ['created_at', 'updated_at', 'author', 'provenance'];
  var RULE_KNOWN = ['rule_id', 'priority', 'group', 'description', 'condition', 'condition_ui', 'actions', 'id', 'action', 'params', 'output'];
  function normalizeLogicMeta(meta) {
    var src = isPlainObject(meta) ? meta : {};
    var out = {
      created_at: src.created_at === undefined || src.created_at === null ? '' : String(src.created_at),
      updated_at: src.updated_at === undefined || src.updated_at === null ? '' : String(src.updated_at),
      author: src.author === undefined || src.author === null ? '人工' : String(src.author),
      provenance: src.provenance === undefined ? null : deepClone(src.provenance)
    };
    copyUnknown(out, src, LOGIC_META_KNOWN);
    return out;
  }
  function normalizeRules(src) {
    var rules = Array.isArray(src.rules) ? src.rules : [];
    var out = [];
    for (var i = 0; i < rules.length; i++) {
      var r = isPlainObject(rules[i]) ? rules[i] : {};
      var rid = r.rule_id !== undefined && r.rule_id !== null && String(r.rule_id) !== '' ? String(r.rule_id) : ('R' + (i + 1));
      var prio = r.priority;
      if (typeof prio === 'string' && prio.trim() !== '' && isFinite(Number(prio))) prio = Number(prio);
      if (typeof prio !== 'number' || !isFinite(prio)) prio = 100;
      var rule = {
        rule_id: rid,
        priority: prio,
        group: r.group !== undefined && r.group !== null && String(r.group) !== '' ? String(r.group) : 'default',
        description: r.description !== undefined && r.description !== null ? String(r.description) : '',
        condition: r.condition !== undefined && r.condition !== null ? String(r.condition) : '',
        actions: normalizeRuleActions(r)
      };
      if (r.condition_ui !== undefined) rule.condition_ui = deepClone(r.condition_ui);
      copyUnknown(rule, r, RULE_KNOWN);
      out.push(rule);
    }
    return out;
  }
  function normalizeLogicGroup(obj) {
    if (!isPlainObject(obj)) throw new Error('normalizeLogicGroup：输入必须是 JSON 对象');
    var src = obj;
    var name = src.logic_group || src.逻辑组 || src.name || '未命名逻辑组';
    var out = {
      $schema: SCHEMA_LOGIC,
      schema_version: 2,
      logic_group: String(name),
      title: src.title !== undefined && src.title !== null && String(src.title) !== '' ? String(src.title) : String(name),
      description: src.description !== undefined && src.description !== null ? String(src.description)
        : (src.逻辑说明 !== undefined && src.逻辑说明 !== null ? String(src.逻辑说明) : ''),
      mode: src.mode === 'llm' ? 'llm' : 'manual',
      meta: normalizeLogicMeta(src.meta),
      rules: normalizeRules(src),
      atoms: {}
    };
    copyUnknown(out, src, LOGIC_KNOWN.concat(LOGIC_LEGACY));
    out.atoms = buildCustomAtoms(out.rules, src.atoms);
    return out;
  }

  /* ============================================================
   * 九、数据表规范化（v1 → v2）
   * ============================================================ */
  var DATA_KNOWN = ['$schema', 'schema_version', 'data_table', 'logic_group', 'description', 'meta', 'records'];
  var DATA_LEGACY = ['数据表', '所属逻辑组', '逻辑说明', '格式'];
  var DATA_META_KNOWN = ['created_at', 'updated_at', 'source', 'original_file', 'protected'];
  function normalizeDataMeta(meta) {
    var src = isPlainObject(meta) ? meta : {};
    var source = src.source;
    if (source !== 'builtin' && source !== 'excel' && source !== 'manual') source = 'manual';
    var out = {
      created_at: src.created_at === undefined || src.created_at === null ? '' : String(src.created_at),
      updated_at: src.updated_at === undefined || src.updated_at === null ? '' : String(src.updated_at),
      source: source,
      original_file: src.original_file === undefined ? null : deepClone(src.original_file),
      protected: !!src.protected
    };
    copyUnknown(out, src, DATA_META_KNOWN);
    return out;
  }
  function normalizeDataTable(obj) {
    if (!isPlainObject(obj)) throw new Error('normalizeDataTable：输入必须是 JSON 对象');
    var src = obj;
    var name = src.data_table || src.数据表 || src.name || '未命名数据表';
    var records = [];
    if (Array.isArray(src.records)) records = deepClone(src.records);
    else if (Array.isArray(src.数据记录)) records = deepClone(src.数据记录);
    var out = {
      $schema: SCHEMA_DATA,
      schema_version: 2,
      data_table: String(name),
      logic_group: src.logic_group !== undefined && src.logic_group !== null ? String(src.logic_group)
        : (src.所属逻辑组 !== undefined && src.所属逻辑组 !== null ? String(src.所属逻辑组) : ''),
      description: src.description !== undefined && src.description !== null ? String(src.description)
        : (src.逻辑说明 !== undefined && src.逻辑说明 !== null ? String(src.逻辑说明) : ''),
      meta: normalizeDataMeta(src.meta),
      records: records
    };
    copyUnknown(out, src, DATA_KNOWN.concat(DATA_LEGACY));
    return out;
  }

  /* ============================================================
   * 十、编译：v2 动作联合类型 → 引擎可执行动作
   * ============================================================ */
  function compileAction(act, rule, actionIndex) {
    if (act.type === 'assign') {
      // assign 编译为内置 dict_04：state[output] = value。
      // key 必须是"带引号的字符串字面量"（不能是裸字段名）：引擎 resolveInput 会先按
      // Python 字面量解析，裸标识符在 state 里存在同名字段时会被当成表达式求值 → 写错键。
      return { atom_id: 'dict_04', params: { d: 'state', key: JSON.stringify(extractFieldName(act.output)), value: act.value } };
    }
    if (act.type === 'arith' || act.type === 'grade' || act.type === 'iterate') {
      return { atom_id: customAtomId(act.type, rule.rule_id, actionIndex + 1), params: {} };
    }
    var out = {
      atom_id: String(act.atom_id || ''),
      params: isPlainObject(act.params) ? deepClone(act.params) : {}
    };
    if (act.output !== undefined && act.output !== null && String(act.output) !== '') out.output = extractFieldName(act.output);
    return out;
  }
  function runtimeAtom(id, def) {
    return { id: id, format: def.format, code: def.code, note: def.note, port: deepClone(def.port) };
  }
  function compileLogicGroup(lg) {
    var norm = normalizeLogicGroup(lg);
    var rules = [];
    for (var i = 0; i < norm.rules.length; i++) {
      var r = norm.rules[i];
      var acts = [];
      for (var j = 0; j < r.actions.length; j++) acts.push(compileAction(r.actions[j], r, j));
      var cr = {
        rule_id: r.rule_id,
        priority: r.priority,
        group: r.group,
        description: r.description,
        condition: r.condition,
        actions: acts
      };
      if (r.condition_ui !== undefined) cr.condition_ui = deepClone(r.condition_ui);
      rules.push(cr);
    }
    var atoms = {};
    var ids = Object.keys(norm.atoms);
    for (var k = 0; k < ids.length; k++) atoms[ids[k]] = runtimeAtom(ids[k], norm.atoms[ids[k]]);
    return {
      logic_group: norm.logic_group,
      title: norm.title,
      description: norm.description,
      mode: norm.mode,
      meta: norm.meta,
      rules: rules,
      atoms: atoms
    };
  }
  /* 171 内置原子 + 自定义原子 → 引擎 runChain 的 atoms 映射 */
  function buildAtoms(lg) {
    var builtin = getBuiltinAtoms();
    var out = {};
    var ids = Object.keys(builtin);
    for (var i = 0; i < ids.length; i++) out[ids[i]] = builtin[ids[i]];
    if (lg !== undefined && lg !== null) {
      var norm = normalizeLogicGroup(lg);
      var cids = Object.keys(norm.atoms);
      for (var j = 0; j < cids.length; j++) out[cids[j]] = runtimeAtom(cids[j], norm.atoms[cids[j]]);
    }
    return out;
  }
  function buildAtomsFromCompiled(compiled) {
    var builtin = getBuiltinAtoms();
    var out = {};
    var ids = Object.keys(builtin);
    for (var i = 0; i < ids.length; i++) out[ids[i]] = builtin[ids[i]];
    var cids = Object.keys(compiled.atoms || {});
    for (var j = 0; j < cids.length; j++) out[cids[j]] = compiled.atoms[cids[j]];
    return out;
  }

  /* ============================================================
   * 十一、两库边界校验
   * ============================================================ */
  var DATA_KEYS = ['records', '数据记录', 'rows', 'data_rows'];
  function validateLogicGroup(obj) {
    var errors = [];
    var warnings = [];
    var norm;
    try {
      norm = normalizeLogicGroup(obj);
    } catch (e) {
      errors.push({ code: 'E_L000', msg: '逻辑组无法规范化：' + String((e && e.message) || e), path: '$' });
      return { ok: false, errors: errors, warnings: warnings };
    }
    var i, j, k;
    // E_L001 逻辑组不得存数据记录
    for (i = 0; i < DATA_KEYS.length; i++) {
      if (hasOwn(norm, DATA_KEYS[i])) {
        errors.push({
          code: 'E_L001',
          msg: '逻辑组不得包含数据记录键 "' + DATA_KEYS[i] + '"（两库分离：记录请放 数据库/数据表/）',
          path: '$.' + DATA_KEYS[i]
        });
      }
    }
    for (i = 0; i < norm.rules.length; i++) {
      for (j = 0; j < DATA_KEYS.length; j++) {
        if (hasOwn(norm.rules[i], DATA_KEYS[j])) {
          errors.push({
            code: 'E_L001',
            msg: '规则内不得包含数据记录键 "' + DATA_KEYS[j] + '"（condition_ui.rows 除外）',
            path: '$.rules[' + i + '].' + DATA_KEYS[j]
          });
        }
      }
    }
    // E_L002 逻辑组不得出现数据表键
    if (hasOwn(norm, '数据表') || hasOwn(norm, 'data_table')) {
      errors.push({
        code: 'E_L002',
        msg: '逻辑组不得包含数据表键 "数据表"/"data_table"（两库分离：数据表请放 数据库/数据表/）',
        path: hasOwn(norm, 'data_table') ? '$.data_table' : '$.数据表'
      });
    }
    // E_L003 条件必须非空且可解析（state 用空对象预检）
    var eng = engineAPI();
    var builtin = getBuiltinAtoms();
    for (i = 0; i < norm.rules.length; i++) {
      var rule = norm.rules[i];
      var cond = String(rule.condition === undefined || rule.condition === null ? '' : rule.condition).trim();
      var condPath = '$.rules[' + i + '].condition';
      if (!cond) {
        errors.push({ code: 'E_L003', msg: '规则 ' + rule.rule_id + ' 的 condition 为空', path: condPath });
        continue;
      }
      var pre = eng.evalCondition(cond, {}, {});
      if (!pre.ok) {
        errors.push({ code: 'E_L003', msg: '规则 ' + rule.rule_id + ' 的 condition 无法解析：' + pre.error, path: condPath });
      }
    }
    // E_L004 动作引用的原子必须存在（171 内置 或 自定义）
    for (i = 0; i < norm.rules.length; i++) {
      var rr = norm.rules[i];
      for (j = 0; j < rr.actions.length; j++) {
        var act = rr.actions[j];
        if (act.type !== 'atom') continue;
        var aid = String(act.atom_id || '').trim();
        var actPath = '$.rules[' + i + '].actions[' + j + '].atom_id';
        if (!aid) {
          errors.push({ code: 'E_L004', msg: '规则 ' + rr.rule_id + ' 第 ' + (j + 1) + ' 个动作缺少 atom_id', path: actPath });
          continue;
        }
        var isBuiltin = hasOwn(builtin, aid);
        var isCustom = hasOwn(norm.atoms, aid);
        if (!isBuiltin && !isCustom) {
          errors.push({
            code: 'E_L004',
            msg: '动作引用的原子不存在："' + aid + '"（不在 171 原子库，也不在自定义原子中；23 个 kind=unsupported 属保留原子，仍算存在）',
            path: actPath
          });
        }
      }
    }
    // W_L001 params 里疑似整条记录对象（≥3 个键的对象字面量）
    for (i = 0; i < norm.rules.length; i++) {
      var r2 = norm.rules[i];
      for (j = 0; j < r2.actions.length; j++) {
        if (r2.actions[j].type !== 'atom') continue;
        var params = r2.actions[j].params;
        if (!isPlainObject(params)) continue;
        var pkeys = Object.keys(params);
        for (k = 0; k < pkeys.length; k++) {
          var pv = params[pkeys[k]];
          if (isPlainObject(pv) && Object.keys(pv).length >= 3) {
            warnings.push({
              code: 'W_L001',
              msg: '参数 "' + pkeys[k] + '" 疑似整条记录对象（' + Object.keys(pv).length + ' 个键）：规则里不应存数据，请改为字段名引用',
              path: '$.rules[' + i + '].actions[' + j + '].params.' + pkeys[k]
            });
          }
        }
      }
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }
  function validateDataTable(obj) {
    var errors = [];
    var warnings = [];
    var norm;
    try {
      norm = normalizeDataTable(obj);
    } catch (e) {
      errors.push({ code: 'E_D000', msg: '数据表无法规范化：' + String((e && e.message) || e), path: '$' });
      return { ok: false, errors: errors, warnings: warnings };
    }
    var forbidden = ['rules', 'atoms', 'condition'];
    for (var i = 0; i < forbidden.length; i++) {
      if (hasOwn(norm, forbidden[i])) {
        errors.push({
          code: 'E_D001',
          msg: '数据表不得包含规则键 "' + forbidden[i] + '"（两库分离：规则请放 逻辑库/规则/）',
          path: '$.' + forbidden[i]
        });
      }
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  /* ============================================================
   * 十二、稳定导出（2 空格、字段顺序固定）
   * ============================================================ */
  function exportLogicGroup(lg) {
    return JSON.stringify(normalizeLogicGroup(lg), null, 2);
  }
  function exportDataTable(dt) {
    return JSON.stringify(normalizeDataTable(dt), null, 2);
  }
  /* 供外部独立复核 logic_sha256：canonicalString(lg[, 'data']) */
  function canonicalString(obj, kind) {
    return kind === 'data' ? exportDataTable(obj) : exportLogicGroup(obj);
  }

  /* ============================================================
   * 十三、空模板
   * ============================================================ */
  function emptyLogicGroup(name) {
    var n = name === undefined || name === null || String(name) === '' ? '未命名逻辑组' : String(name);
    var now = nowISO();
    return {
      $schema: SCHEMA_LOGIC,
      schema_version: 2,
      logic_group: n,
      title: n,
      description: '',
      mode: 'manual',
      meta: { created_at: now, updated_at: now, author: '人工', provenance: null },
      rules: [],
      atoms: {}
    };
  }
  function emptyDataTable(name, logicGroup) {
    var n = name === undefined || name === null || String(name) === '' ? '未命名数据表' : String(name);
    var now = nowISO();
    return {
      $schema: SCHEMA_DATA,
      schema_version: 2,
      data_table: n,
      logic_group: logicGroup === undefined || logicGroup === null ? '' : String(logicGroup),
      description: '',
      meta: { created_at: now, updated_at: now, source: 'manual', original_file: null, protected: false },
      // 空模板含一条空记录，便于数据库应用"新建后直接录入第一行"
      records: [{}]
    };
  }

  /* ============================================================
   * 十四、运行（单记录 / 整表）
   * ============================================================ */
  function hasErrorEvents(events) {
    for (var i = 0; i < (events || []).length; i++) {
      var k = events[i] && events[i].kind;
      if (k === 'condition_error' || k === 'action_error') return true;
    }
    return false;
  }
  function aggregateChangedFields(steps) {
    var out = [];
    for (var i = 0; i < (steps || []).length; i++) {
      var cfs = steps[i].changed_fields || [];
      for (var j = 0; j < cfs.length; j++) if (out.indexOf(cfs[j]) < 0) out.push(cfs[j]);
    }
    return out;
  }
  function runCompiled(compiled, atoms, record, opts) {
    var eng = engineAPI();
    opts = opts || {};
    try {
      var res = eng.runChain({
        rules: compiled.rules,
        atoms: atoms,
        initial_state: isPlainObject(record) ? record : {},
        max_iter: opts.max_iter || 50,
        log: opts.log || null,
        onStep: opts.onStep || null
      });
      var hardError = hasErrorEvents(res.events);
      return {
        ok: !hardError && res.stopped_reason !== 'max_iter',
        final_state: res.final_state,
        steps: res.steps,
        events: res.events,
        iterations: res.iterations,
        fires: res.fires,
        stopped_reason: res.stopped_reason,
        error: null
      };
    } catch (e) {
      return {
        ok: false,
        final_state: null,
        steps: [],
        events: [],
        iterations: 0,
        fires: 0,
        stopped_reason: null,
        error: '运行失败：' + String((e && e.message) || e)
      };
    }
  }
  function runRecord(lg, record, opts) {
    var compiled, atoms;
    try {
      compiled = compileLogicGroup(lg);
      atoms = buildAtomsFromCompiled(compiled);
    } catch (e) {
      return {
        ok: false,
        final_state: null,
        steps: [],
        events: [],
        iterations: 0,
        fires: 0,
        stopped_reason: null,
        error: '编译逻辑组失败：' + String((e && e.message) || e)
      };
    }
    return runCompiled(compiled, atoms, record, opts);
  }
  var _runSeq = 0;
  function runTable(lg, dataTable, opts) {
    opts = opts || {};
    var startedAt = nowISO();
    var normLg, normDt;
    try {
      normLg = normalizeLogicGroup(lg);
      normDt = normalizeDataTable(dataTable);
    } catch (e) {
      return {
        run_id: 'run_' + Math.floor(Date.now() / 1000).toString(36) + '_' + (++_runSeq),
        started_at: startedAt,
        logic_group: '',
        data_table: '',
        logic_sha256: '',
        logic_canonical: '',
        runs: [],
        summary: { total: 0, ok: 0, max_iter: 0, errors: 1 },
        error: '规范化失败：' + String((e && e.message) || e)
      };
    }
    var canonical = exportLogicGroup(normLg);
    var compiled;
    var atoms;
    try {
      compiled = compileLogicGroup(normLg);
      atoms = buildAtomsFromCompiled(compiled);
    } catch (e2) {
      return {
        run_id: 'run_' + Math.floor(Date.now() / 1000).toString(36) + '_' + (++_runSeq),
        started_at: startedAt,
        logic_group: normLg.logic_group,
        data_table: normDt.data_table,
        logic_sha256: sha256Hex(canonical),
        logic_canonical: canonical,
        runs: [],
        summary: { total: normDt.records.length, ok: 0, max_iter: 0, errors: normDt.records.length },
        error: '编译逻辑组失败：' + String((e2 && e2.message) || e2)
      };
    }
    var runs = [];
    var summary = { total: normDt.records.length, ok: 0, max_iter: 0, errors: 0 };
    for (var i = 0; i < normDt.records.length; i++) {
      var rec = normDt.records[i];
      var r = runCompiled(compiled, atoms, rec, opts);
      var hardError = !r.ok && r.stopped_reason !== 'max_iter';
      var rowOk = r.ok;
      runs.push({
        index: i + 1,
        input: deepClone(isPlainObject(rec) ? rec : {}),
        final_state: r.final_state,
        steps: r.steps,
        events: r.events,
        iterations: r.iterations,
        fires: r.fires,
        stopped_reason: r.stopped_reason,
        changed_fields: aggregateChangedFields(r.steps),
        ok: rowOk,
        error: r.error
      });
      if (hardError) summary.errors++;
      else if (r.stopped_reason === 'max_iter') summary.max_iter++;
      else summary.ok++;
    }
    return {
      run_id: 'run_' + Math.floor(Date.now() / 1000).toString(36) + '_' + (++_runSeq),
      started_at: startedAt,
      logic_group: normLg.logic_group,
      data_table: normDt.data_table,
      logic_sha256: sha256Hex(canonical),
      logic_canonical: canonical,
      runs: runs,
      summary: summary
    };
  }

  /* ============================================================
   * 十五、对外 API
   * ============================================================ */
  return {
    version: VERSION,
    schema: { logic: SCHEMA_LOGIC, data: SCHEMA_DATA },
    normalizeLogicGroup: normalizeLogicGroup,
    validateLogicGroup: validateLogicGroup,
    normalizeDataTable: normalizeDataTable,
    validateDataTable: validateDataTable,
    compileLogicGroup: compileLogicGroup,
    buildAtoms: buildAtoms,
    runRecord: runRecord,
    runTable: runTable,
    exportLogicGroup: exportLogicGroup,
    exportDataTable: exportDataTable,
    emptyLogicGroup: emptyLogicGroup,
    emptyDataTable: emptyDataTable,
    canonicalString: canonicalString,
    customAtomId: customAtomId,
    getBuiltinAtoms: getBuiltinAtoms,
    getBuiltinAtomList: getBuiltinAtomList,
    sha256Hex: sha256Hex,
    pyValueFromText: pyValueFromText,
    extractFieldName: extractFieldName
  };
});
