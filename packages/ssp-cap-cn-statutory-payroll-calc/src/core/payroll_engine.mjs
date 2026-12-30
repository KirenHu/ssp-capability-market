/**
 * Hardened China 12-City Statutory Social Insurance, Housing Fund & Cumulative YTD IIT Payroll Engine.
 * Derived from MIT upstream and fixed for SSP Enterprise Capability Market:
 * 1. CRITICAL FIX: Eliminated double-deduction of housing fund in computePayroll & validatePayroll
 *    (calcSocial now exposes unambiguous insurance_per_total, insurance_emp_total, fund_per_amt,
 *    fund_emp_amt, combined_per_total, combined_emp_total).
 * 2. CRITICAL FIX: Hardened safeEval with unary minus support, divide/modulo-by-zero rejection,
 *    unmatched parentheses rejection, strict non-finite guard, and identifier/call injection guard.
 * 3. CRITICAL FIX: Reject negative base/contract_salary/invalid months loudly instead of clamping UP.
 * 4. HIGH FIX: RFC 4180 CSV escaping + spreadsheet formula-injection neutralization in emitPayslip.
 * 5. Copy-on-write tenant isolation strictly inside --data (read-only package seed fallback).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from '../lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.join(__dirname, 'data');

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

export function round2(x) {
  return Math.round((x + Number.EPSILON) * 100) / 100;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function norm(s) {
  return String(s).toLowerCase().replace(/[\s_\-（）()\/]/g, '');
}

function assertNonNegativeFinite(val, name) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${name}: must be a non-negative finite number (got ${JSON.stringify(val)})`);
  }
  return n;
}

// ---------- Hardened Restricted Expression Evaluator (No eval / No RCE) ----------
function tokenize(s) {
  const out = [];
  const re = /\s*([A-Za-z_][A-Za-z0-9_]*|[0-9]+(?:\.[0-9]+)?|\.[0-9]+|[+\-*/%()]|.)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const t = m[1];
    if (t === '' || /^\s+$/.test(t)) continue;
    if (!/^([A-Za-z_][A-Za-z0-9_]*|[0-9]+(?:\.[0-9]+)?|\.[0-9]+|[+\-*/%()])$/.test(t)) {
      throw new Error(`非法表达式字符: ${t}`);
    }
    out.push(t);
  }
  return out;
}

const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, 'u-': 3, 'u+': 3 };

function toRPN(tokens) {
  const out = [];
  const op = [];
  let expectOperand = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (/^(?:[0-9]|\.[0-9])/.test(t)) {
      if (!expectOperand) throw new Error(`表达式语法错误，缺少运算符: ${t}`);
      out.push(t);
      expectOperand = false;
    } else if (/^[A-Za-z_]/.test(t)) {
      if (!expectOperand) throw new Error(`表达式语法错误，缺少运算符: ${t}`);
      if (tokens[i + 1] === '(') {
        throw new Error(`不允许函数调用: ${t}(...)`);
      }
      out.push(t);
      expectOperand = false;
    } else if (t === '(') {
      if (!expectOperand) throw new Error('表达式语法错误: 意外的左括号');
      op.push(t);
      expectOperand = true;
    } else if (t === ')') {
      if (expectOperand) throw new Error('表达式语法错误: 空括号或意外的右括号');
      let foundOpen = false;
      while (op.length) {
        const top = op.pop();
        if (top === '(') {
          foundOpen = true;
          break;
        }
        out.push(top);
      }
      if (!foundOpen) throw new Error('括号不匹配: 多余的右括号 )');
      expectOperand = false;
    } else if (t === '+' || t === '-' || t === '*' || t === '/' || t === '%') {
      if (expectOperand) {
        if (t === '-' || t === '+') {
          const u = t === '-' ? 'u-' : 'u+';
          // Right-associative unary operator
          while (op.length && op[op.length - 1] in PREC && PREC[op[op.length - 1]] > PREC[u]) {
            out.push(op.pop());
          }
          op.push(u);
          continue;
        }
        throw new Error(`表达式语法错误: 运算符 ${t} 缺少左操作数`);
      }
      while (op.length && op[op.length - 1] in PREC && PREC[op[op.length - 1]] >= PREC[t]) {
        out.push(op.pop());
      }
      op.push(t);
      expectOperand = true;
    } else {
      throw new Error(`非法字符: ${t}`);
    }
  }
  if (expectOperand && tokens.length > 0) {
    throw new Error('表达式不完整: 末尾缺少操作数');
  }
  while (op.length) {
    const top = op.pop();
    if (top === '(') throw new Error('括号不匹配: 存在未闭合的左括号 (');
    out.push(top);
  }
  return out;
}

function evalRPN(rpn, vars) {
  const st = [];
  for (const t of rpn) {
    if (t === 'u-' || t === 'u+') {
      if (st.length < 1) throw new Error('表达式语法错误: 一元运算符缺少操作数');
      const a = st.pop();
      st.push(t === 'u-' ? -a : +a);
    } else if (/^(?:[0-9]|\.[0-9])/.test(t)) {
      st.push(Number(t));
    } else if (/^[A-Za-z_]/.test(t)) {
      if (!Object.prototype.hasOwnProperty.call(vars, t)) {
        throw new Error(`未定义变量: ${t}`);
      }
      const v = Number(vars[t]);
      if (!Number.isFinite(v)) {
        throw new Error(`变量 ${t} 非有限数值: ${vars[t]}`);
      }
      st.push(v);
    } else {
      if (st.length < 2) throw new Error(`表达式语法错误: 运算符 ${t} 缺少操作数`);
      const b = st.pop();
      const a = st.pop();
      let r;
      switch (t) {
        case '+': r = a + b; break;
        case '-': r = a - b; break;
        case '*': r = a * b; break;
        case '/':
          if (b === 0) throw new Error('除数不能为零');
          r = a / b;
          break;
        case '%':
          if (b === 0) throw new Error('取模除数不能为零');
          r = a % b;
          break;
        default:
          throw new Error(`未知运算符: ${t}`);
      }
      if (!Number.isFinite(r)) {
        throw new Error('表达式计算结果溢出或非有限数值');
      }
      st.push(r);
    }
  }
  if (st.length !== 1 || !Number.isFinite(st[0])) {
    throw new Error('表达式语法错误或结果非有限数值');
  }
  return st[0];
}

export function safeEval(expr, vars) {
  if (expr === null || expr === undefined || String(expr).trim() === '') return 0;
  const tokens = tokenize(String(expr));
  if (tokens.length === 0) return 0;
  return evalRPN(toRPN(tokens), vars || {});
}

// ---------- Tenant Data Loaders (Read-Only Seed + Copy-on-Write Tenant Override) ----------
export function loadStatutory(sandbox) {
  const overridePath = sandbox.resolve('statutory.json', { mustExist: false, allowRoot: false });
  if (fs.existsSync(overridePath)) {
    return readJson(overridePath);
  }
  return readJson(path.join(SEED_DIR, 'statutory.json'));
}

export function loadSynonyms(sandbox) {
  const overridePath = sandbox.resolve('column_synonyms.json', { mustExist: false, allowRoot: false });
  if (fs.existsSync(overridePath)) {
    return readJson(overridePath);
  }
  return readJson(path.join(SEED_DIR, 'column_synonyms.json'));
}

export function defaultProfile() {
  return {
    company: '未命名企业',
    city: '北京',
    salary_split: { base: 0.4, post: 0.4, perf: 0.2 },
    rounding: 'round2',
    special_additional_source: 'per_employee',
    tax_exempt_dict: {},
    injury_rate: 0.004,
    note: '企业配置：属地/公积金比例/薪资拆分比/免税项/舍入/专项附加来源/工伤费率(按行业风险,仅单位缴纳)',
  };
}

export function loadProfile(sandbox, profileRelPath = 'company_profile.json') {
  const target = sandbox.resolve(profileRelPath, { mustExist: false, allowRoot: true });
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    return readJson(target);
  }
  const defaultTenantPath = sandbox.resolve('company_profile.json', { mustExist: false, allowRoot: false });
  if (fs.existsSync(defaultTenantPath) && fs.statSync(defaultTenantPath).isFile()) {
    return readJson(defaultTenantPath);
  }
  const seedProfile = path.join(SEED_DIR, 'company_profile.json');
  if (fs.existsSync(seedProfile)) {
    return readJson(seedProfile);
  }
  return defaultProfile();
}

export function saveProfile(sandbox, profile, profileRelPath = 'company_profile.json') {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('profile must be a valid JSON object');
  }
  const target = sandbox.resolve(profileRelPath, { mustExist: false, allowRoot: false });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(profile, null, 2) + '\n', 'utf8');
  return { path: sandbox.toRelative(target), profile };
}

export function updateStatutoryCity(sandbox, city, cityConfig) {
  const stat = loadStatutory(sandbox);
  if (city && cityConfig) {
    stat.cities[city] = cityConfig;
    const dst = sandbox.resolve('statutory.json', { mustExist: false, allowRoot: false });
    fs.writeFileSync(dst, JSON.stringify(stat, null, 2) + '\n', 'utf8');
    return { updated_city: city, path: sandbox.toRelative(dst), cities: Object.keys(stat.cities) };
  }
  return {
    version: stat._meta.version,
    cities: Object.keys(stat.cities),
    pending_2026: stat._meta.pending_2026 || [],
    note: stat._meta.note,
  };
}

// ---------- Statutory Social Insurance & Housing Fund (Fixed: No Double Deduction!) ----------
function getCity(stat, city) {
  const c = stat.cities[city];
  if (!c) {
    throw new Error(`未收录城市: ${city}（已收录：${Object.keys(stat.cities).join('/')}）`);
  }
  return c;
}

export function calcSocial(stat, city, baseInput, opts = {}) {
  const base = assertNonNegativeFinite(baseInput, 'base');
  const fundBaseInput = opts.fund_base !== undefined ? assertNonNegativeFinite(opts.fund_base, 'fund_base') : base;
  const injuryRate = opts.injury_rate !== undefined ? assertNonNegativeFinite(opts.injury_rate, 'injury_rate') : 0;
  if (injuryRate > 0.1) {
    throw new Error(`Invalid injury_rate: ${injuryRate} exceeds maximum 0.1`);
  }

  const c = getCity(stat, city);
  const sb = clamp(base, c.social_base_floor, c.social_base_cap);
  const fb = clamp(fundBaseInput, c.fund_base_floor, c.fund_base_cap);

  const lines = [];
  let insEmpTotal = 0;
  let insPerTotal = 0;

  for (const [k, v] of Object.entries(c.insurance)) {
    const fl = v.base_floor !== undefined ? v.base_floor : c.social_base_floor;
    const ca = v.base_cap !== undefined ? v.base_cap : c.social_base_cap;
    const ib = clamp(base, fl, ca);
    const e = round2(ib * (v.emp || 0));
    const p = round2(ib * (v.per || 0) + (v.per_fixed || 0));
    insEmpTotal = round2(insEmpTotal + e);
    insPerTotal = round2(insPerTotal + p);
    lines.push({
      item: k,
      base: ib,
      emp_rate: v.emp || 0,
      emp_amt: e,
      per_rate: v.per || 0,
      per_fixed: v.per_fixed || 0,
      per_amt: p,
    });
  }

  const injuryAmt = round2(sb * injuryRate);
  insEmpTotal = round2(insEmpTotal + injuryAmt);
  lines.push({
    item: '工伤',
    base: sb,
    emp_rate: injuryRate,
    emp_amt: injuryAmt,
    per_rate: 0,
    per_fixed: 0,
    per_amt: 0,
    employer_only: true,
  });

  const fundEmpAmt = round2(fb * c.fund.emp);
  const fundPerAmt = round2(fb * c.fund.per);
  const housingFund = {
    base: fb,
    emp_rate: c.fund.emp,
    emp_amt: fundEmpAmt,
    per_rate: c.fund.per,
    per_amt: fundPerAmt,
  };

  const combinedEmpTotal = round2(insEmpTotal + fundEmpAmt);
  const combinedPerTotal = round2(insPerTotal + fundPerAmt);

  return {
    city,
    social_base: sb,
    fund_base: fb,
    insurance: lines,
    housing_fund: housingFund,
    insurance_emp_total: insEmpTotal,
    insurance_per_total: insPerTotal,
    fund_emp_amt: fundEmpAmt,
    fund_per_amt: fundPerAmt,
    combined_emp_total: combinedEmpTotal,
    combined_per_total: combinedPerTotal,
  };
}

// ---------- Cumulative YTD Individual Income Tax (7-Bracket Statutory Method) ----------
export function calcIIT(stat, cumIncome, cumSocialPer, cumFundPer, cumSpecial, months, alreadyWithheld) {
  const inc = assertNonNegativeFinite(cumIncome, 'cum_income');
  const soc = assertNonNegativeFinite(cumSocialPer, 'cum_social_per');
  const fund = assertNonNegativeFinite(cumFundPer, 'cum_fund_per');
  const sp = assertNonNegativeFinite(cumSpecial, 'cum_special');
  const withheld = assertNonNegativeFinite(alreadyWithheld, 'already_withheld');
  const m = Number(months);
  if (!Number.isInteger(m) || m < 1 || m > 12) {
    throw new Error(`Invalid months: must be integer 1..12 (got ${JSON.stringify(months)})`);
  }

  const T = stat.iit.threshold_monthly;
  const cumTaxable = round2(inc - T * m - soc - fund - sp);
  const taxable = Math.max(0, cumTaxable);
  let rate = 0;
  let quick = 0;
  for (const lv of stat.iit.withholding_levels) {
    if (lv.upper === null || taxable <= lv.upper) {
      rate = lv.rate;
      quick = lv.quick;
      break;
    }
  }
  const cumTax = round2(Math.max(0, taxable * rate - quick));
  const thisTax = round2(Math.max(0, cumTax - withheld));
  return {
    cum_taxable: cumTaxable,
    rate,
    quick,
    cum_tax: cumTax,
    this_tax: thisTax,
  };
}

function sumSpecial(sa) {
  if (!sa) return 0;
  let sum = 0;
  for (const v of Object.values(sa)) {
    sum += assertNonNegativeFinite(v || 0, 'special_additional');
  }
  return round2(sum);
}

// ---------- Import Adapter ----------
function inferField(syn, header) {
  const h = norm(header);
  let best = null;
  let bestLen = 0;
  for (const [field, alts] of Object.entries(syn)) {
    if (field === '_meta') continue;
    for (const a of alts) {
      const na = norm(a);
      if (na === h) return { field, score: 1.0 };
      if (na.length >= 2 && (h.includes(na) || na.includes(h)) && na.length > bestLen) {
        best = { field, score: 0.7 };
        bestLen = na.length;
      }
    }
  }
  return best;
}

export function importTable(syn, rows, hintMap) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('rows 为空或非数组');
  }
  const sample = rows[0];
  const headers = Array.isArray(sample) ? rows[0] : Object.keys(sample);
  const dataRows = Array.isArray(sample) ? rows.slice(1) : rows;
  const mapping = {};
  const unmatched = [];
  const usedFields = {};
  for (const h of headers) {
    let inf = inferField(syn, h);
    if (hintMap && hintMap[h] !== undefined && hintMap[h] !== null && hintMap[h] !== '') {
      inf = { field: hintMap[h], score: 1.0, forced: true };
    }
    if (inf && !usedFields[inf.field]) {
      mapping[h] = { field: inf.field, score: inf.score };
      usedFields[inf.field] = true;
    } else if (inf && usedFields[inf.field]) {
      mapping[h] = { field: inf.field, score: inf.score, warn: '该规范字段已被其他表头占用' };
    } else {
      unmatched.push(h);
    }
  }
  const canonical = ['name', 'contract_salary'];
  const missing = canonical.filter((f) => !Object.values(mapping).some((m) => m.field === f));
  const normalized = dataRows.slice(0, 2).map((r) => {
    const obj = {};
    headers.forEach((h, i) => {
      const v = Array.isArray(r) ? r[i] : r[h];
      if (mapping[h]) obj[mapping[h].field] = v;
    });
    return obj;
  });
  return {
    headers,
    mapping,
    unmatched,
    missing_required: missing,
    normalized_sample: normalized,
    row_count: dataRows.length,
  };
}

// ---------- Payroll Orchestration & Verification (Fixed Housing Fund Accounting!) ----------
function csvCellSafe(val, { allowNegativeNumber = false } = {}) {
  let s = String(val ?? '');
  if (/^[=+@\t\r]/.test(s)) {
    s = `'${s}`;
  } else if (s.startsWith('-')) {
    if (!(allowNegativeNumber && /^-\d+(?:\.\d+)?$/.test(s))) {
      s = `'${s}`;
    }
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function emitPayslip(r, name) {
  const nameSan = sanitizeUntrustedText(name || '—', { field: 'employee_name' });
  const rows = [
    ['员工', nameSan.text, false],
    ['属地', r.city, false],
    ['合同/标准工资', r.contract_salary, true],
    ['基本工资', r.base, true],
    ['岗位工资', r.post, true],
    ['绩效工资', r.performance, true],
    ['加项', r.additions, true],
    ['减项', r.deductions, true],
    ['应发合计', r.gross, true],
    ['社保个人', r.social.insurance_per_total, true],
    ['公积金个人', r.social.fund_per_amt, true],
    ['五险一金个人合计', r.social.combined_per_total, true],
    ['专项附加合计', r.special_additional_total, true],
    ['本期个税', r.iit.this_tax, true],
    ['实发合计', r.net, true],
  ];
  const csv = '\ufeff项目,金额\r\n' + rows.map(([k, v, numOk]) => `${csvCellSafe(k)},${csvCellSafe(v, { allowNegativeNumber: numOk })}`).join('\r\n') + '\r\n';
  return {
    csv,
    json: Object.fromEntries(rows.map(([k, v]) => [k, v])),
    prompt_injection_flags: nameSan.flags,
  };
}

export function validatePayroll(r) {
  const issues = [];
  const recomposed = round2(r.base + r.post + r.performance + r.additions - r.deductions);
  if (Math.abs(recomposed - r.gross) > 0.01) {
    issues.push(`应发工资重组不一致: base+post+perf+add-ded=${recomposed} vs gross=${r.gross}`);
  }
  const expectedNet = round2(r.gross - r.social.insurance_per_total - r.social.fund_per_amt - r.iit.this_tax);
  if (Math.abs(expectedNet - r.net) > 0.01) {
    issues.push(`实发工资不一致: ${expectedNet} vs ${r.net}`);
  }
  if (r.company_cost) {
    const expectedCompany = round2(r.gross + r.social.insurance_emp_total + r.social.fund_emp_amt);
    if (Math.abs(expectedCompany - r.company_cost.total) > 0.01) {
      issues.push(`公司总人力成本不一致: ${expectedCompany} vs ${r.company_cost.total}`);
    }
  }
  if (r.gross < 0) issues.push('应发工资为负');
  if (r.net < 0) issues.push('实发工资为负（工资不足以抵扣扣款/税）');
  if (r.iit.cum_taxable < 0 && r.iit.this_tax > 0) issues.push('累计应纳税所得额为负但本期有税，逻辑异常');
  return { ok: issues.length === 0, issues };
}

export function computePayroll(stat, sandbox, params) {
  const {
    city,
    contract_salary,
    employee_name,
    profile,
    perf_formula,
    perf_vars,
    additions = 0,
    deductions = 0,
    social_base,
    fund_base,
    cum_income = 0,
    cum_social_per = 0,
    cum_fund_per = 0,
    cum_special = 0,
    months = 1,
    already_withheld = 0,
    special_additional = {},
  } = params;

  const salary = assertNonNegativeFinite(contract_salary, 'contract_salary');
  const addVal = assertNonNegativeFinite(additions, 'additions');
  const dedVal = assertNonNegativeFinite(deductions, 'deductions');

  const resolvedProfile = Object.assign(defaultProfile(), profile || loadProfile(sandbox) || {});
  const split = resolvedProfile.salary_split || { base: 0.4, post: 0.4, perf: 0.2 };
  const base = round2(salary * split.base);
  const post = round2(salary * split.post);
  const perfCtx = Object.assign({ contract_salary: salary, base, post }, perf_vars || {});
  const perf = round2(perf_formula ? safeEval(perf_formula, perfCtx) : salary * split.perf);
  const gross = round2(base + post + perf + addVal - dedVal);
  if (gross < 0) {
    throw new Error(`Computed gross salary cannot be negative: ${gross}`);
  }

  const sb = social_base !== undefined ? assertNonNegativeFinite(social_base, 'social_base') : gross;
  const fb = fund_base !== undefined ? assertNonNegativeFinite(fund_base, 'fund_base') : gross;
  const injuryRate = resolvedProfile.injury_rate !== undefined ? resolvedProfile.injury_rate : 0;

  const soc = calcSocial(stat, city, sb, { fund_base: fb, injury_rate: injuryRate });
  const sa = sumSpecial(special_additional);

  // FIXED: Use insurance_per_total (social insurance ONLY) + fund_per_amt (housing fund ONCE!)
  const cumInc = round2(assertNonNegativeFinite(cum_income, 'cum_income') + gross);
  const cumSoc = round2(assertNonNegativeFinite(cum_social_per, 'cum_social_per') + soc.insurance_per_total);
  const cumFund = round2(assertNonNegativeFinite(cum_fund_per, 'cum_fund_per') + soc.fund_per_amt);
  const cumSA = round2(assertNonNegativeFinite(cum_special, 'cum_special') + sa);

  const iit = calcIIT(stat, cumInc, cumSoc, cumFund, cumSA, months, already_withheld);

  // FIXED: Deduct employee housing fund ONCE (combined_per_total = insurance_per_total + fund_per_amt)
  const net = round2(gross - soc.combined_per_total - iit.this_tax);
  // FIXED: Count employer housing fund ONCE (combined_emp_total = insurance_emp_total + fund_emp_amt)
  const companyTotal = round2(gross + soc.combined_emp_total);

  const coreResult = {
    city,
    contract_salary: salary,
    split,
    base,
    post,
    performance: perf,
    additions: addVal,
    deductions: dedVal,
    gross,
    social: soc,
    special_additional_total: sa,
    iit,
    net,
    company_cost: {
      gross,
      employer_insurance: soc.insurance_emp_total,
      employer_fund: soc.fund_emp_amt,
      employer_combined: soc.combined_emp_total,
      injury_rate: injuryRate,
      total: companyTotal,
    },
    ytd: {
      cum_income: cumInc,
      cum_social_per: cumSoc,
      cum_fund_per: cumFund,
      cum_special: cumSA,
    },
  };
  coreResult.validation = validatePayroll(coreResult);
  if (employee_name !== undefined) {
    coreResult.payslip = emitPayslip(coreResult, employee_name);
  }
  return coreResult;
}
