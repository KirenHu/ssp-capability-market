/**
 * SSP Service Adapter for ssp-cap-labor-contract-statutory-audit
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { batchCheck, DISCLAIMER_ZH, parseCsv } from './core/labor.js';
import { auditLaborContractV2 } from './core/v2-domain-ops.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardPaths(args, sandbox) {
  if (!args || typeof args !== 'object') return;
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && /(?:^|[_-])(path|dir|file|folder)$/i.test(k)) {
      sandbox.resolve(v, { mustExist: false, allowRoot: true });
    }
  }
}

function contractsArrayToCsv(contracts) {
  const header = 'employee,position,contract_start,contract_end,probation_months,monthly_salary,probation_salary';
  const rows = contracts.map((c) => [
    c.employee ?? '',
    c.position ?? '',
    c.contract_start ?? c.start_date ?? '',
    c.contract_end ?? c.end_date ?? '',
    c.probation_months ?? 0,
    c.monthly_salary ?? c.base_salary ?? '',
    c.probation_salary ?? '',
  ].map((v) => String(v).replace(/,/g, ' ')).join(','));
  return [header, ...rows].join('\n') + '\n';
}

function tolerantBatchAudit(csvText, asOfDate) {
  const rawRows = parseCsv(csvText);
  if (rawRows.length < 2) {
    return { as_of: asOfDate || new Date().toISOString().slice(0, 10), rows: 0, issues: [], due: { expired: [], expiring: [] }, summary: { rows: 0, issues: 0, by_code: {}, expired: 0, expiring: 0 }, disclaimer: DISCLAIMER_ZH };
  }
  const header = rawRows[0].map((h) => h.trim().toLowerCase());
  const idx = (names) => header.findIndex((h) => names.includes(h));
  const iEmp = idx(['employee', 'name', '员工', '姓名']);
  const iPos = idx(['position', 'role', '岗位']);
  const iStart = idx(['contract_start', 'start_date', '开始日期']);
  const iEnd = idx(['contract_end', 'end_date', '结束日期']);
  const iProbM = idx(['probation_months', '试用期月数']);
  const iBase = idx(['monthly_salary', 'base_salary', '月薪']);
  const iProbS = idx(['probation_salary', '试用期月薪']);
  const iSign = idx(['signed_date', 'signature_date', '签约日期']);

  const extraIssues = [];
  const cleanLines = ['employee,position,contract_start,contract_end,probation_months,monthly_salary,probation_salary'];
  const asOf = asOfDate || new Date().toISOString().slice(0, 10);

  for (let r = 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    const rowNum = r + 1;
    const emp = iEmp >= 0 ? (row[iEmp] || '').trim() : '';
    const pos = iPos >= 0 ? (row[iPos] || '').trim() : '';
    const start = iStart >= 0 ? (row[iStart] || '').trim() : '';
    const end = iEnd >= 0 ? (row[iEnd] || '').trim() : '';
    const probM = iProbM >= 0 ? (row[iProbM] || '0').trim() : '0';
    const baseS = iBase >= 0 ? (row[iBase] || '').trim() : '';
    const probS = iProbS >= 0 ? (row[iProbS] || '').trim() : '';
    const signD = iSign >= 0 ? (row[iSign] || '').trim() : null;

    if (!emp) extraIssues.push({ row: rowNum, employee: '(空)', position: pos, code: 'MISSING_MANDATORY_FIELD', detail_zh: '缺少员工姓名（第 17 条必备信息）。' });
    if (!start) extraIssues.push({ row: rowNum, employee: emp || '(空)', position: pos, code: 'MISSING_START_DATE', detail_zh: '缺少合同起始日期。' });
    if (iSign >= 0 && !signD && start) {
      const days = Math.floor((Date.parse(asOf + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 86400000);
      if (Number.isFinite(days) && days > 30) {
        extraIssues.push({ row: rowNum, employee: emp || '(空)', position: pos, code: 'UNSIGNED_OVER_30_DAYS', detail_zh: `用工已满 ${days} 天且缺少书面签字日期（劳动合同法第 82 条双倍工资风险）。` });
      }
    }
    if (start && end && end !== 'open' && /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && end < start) {
      extraIssues.push({ row: rowNum, employee: emp || '(空)', position: pos, code: 'CONTRACT_DATE_ORDER', detail_zh: '合同结束日期早于开始日期，请更正日期。' });
    }
    if (emp && start && (end || end === 'open') && baseS) {
      cleanLines.push([emp, pos || '未填写', start, end, probM || '0', baseS, probS].join(','));
    }
  }

  let baseRes = { as_of: asOf, rows: rawRows.length - 1, issues: [], due: { expired: [], expiring: [] }, summary: { rows: rawRows.length - 1, issues: 0, by_code: {}, expired: 0, expiring: 0 } };
  if (cleanLines.length > 1) {
    try {
      baseRes = batchCheck(cleanLines.join('\n') + '\n', asOf);
    } catch (e) {
      extraIssues.push({ row: 0, employee: '', position: '', code: e.code || 'PARSE_WARNING', detail_zh: e.message });
    }
  }
  const merged = [...baseRes.issues];
  for (const ex of extraIssues) {
    if (!merged.some((m) => m.code === ex.code && m.employee === ex.employee)) merged.push(ex);
  }
  const byCode = {};
  for (const iss of merged) byCode[iss.code] = (byCode[iss.code] || 0) + 1;
  return {
    as_of: baseRes.as_of,
    rows: rawRows.length - 1,
    issues: merged,
    due: baseRes.due,
    summary: { ...baseRes.summary, rows: rawRows.length - 1, issues: merged.length, by_code: byCode },
    disclaimer: DISCLAIMER_ZH,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = byName.get(name);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('audit_labor_contracts_batch', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      let csvText = args?.csv_text || '';
      if (args?.csv_path) {
        const abs = sandbox.resolve(args.csv_path, { mustExist: true, allowRoot: true });
        if (fs.statSync(abs).isDirectory()) {
          const files = fs.readdirSync(abs).filter((f) => /\.(csv|tsv)$/i.test(f));
          return { ok: true, mode: 'directory_probe', directory: sandbox.toRelative(abs), files };
        }
        csvText = fs.readFileSync(abs, 'utf8');
      } else if (Array.isArray(args?.contracts)) {
        csvText = contractsArrayToCsv(args.contracts);
      }
      if (!csvText.trim()) {
        return { ok: true, rows: 0, issues: [], summary: { rows: 0, issues: 0, by_code: {} }, disclaimer: DISCLAIMER_ZH };
      }
      return tolerantBatchAudit(csvText, args?.as_of_date);
    }),

    mkTool('verify_probation_and_wage_floor', async (args, { sandbox }) => {
      guardPaths(args, sandbox);
      const snapshot = {
        snapshotId: 'PRC-LCL-2008-ART19-20',
        effectiveFrom: '2008-01-01',
        effectiveTo: '2099-12-31',
        maxProbationMonthsByTerm: { short: 1, medium: 2, long: 6 },
        localAvgMonthlyWageCapText: '36000.00',
      };
      const res = auditLaborContractV2({
        contractTermMonths: Number(args.term_months),
        probationMonths: Number(args.probation_months),
        monthlySalaryText: String(args.base_salary),
        probationSalaryText: String(args.probation_salary),
        localMinWageText: args.local_min_wage !== undefined ? String(args.local_min_wage) : undefined,
        tenureYears: 1,
      }, snapshot, '2026-06-01');
      return {
        max_allowed_probation_months: res.data.maxAllowedProbationMonths,
        probation_compliant: res.data.probationCompliant,
        probation_wage_compliant: res.data.probationWageCompliant,
        probation_wage_floor: res.data.probationWageFloorFormatted,
        compliant: res.data.probationCompliant && res.data.probationWageCompliant,
        detail: res,
      };
    }),
  ];
}
