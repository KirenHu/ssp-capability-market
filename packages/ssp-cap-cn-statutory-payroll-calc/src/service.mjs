/**
 * SSP Service Adapter for ssp-cap-cn-statutory-payroll-calc
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calcIIT,
  calcSocial,
  computePayroll,
  emitPayslip,
  importTable,
  loadProfile,
  loadStatutory,
  loadSynonyms,
  saveProfile,
  updateStatutoryCity,
} from './core/payroll_engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('manage_payroll_profile', async (args, { sandbox }) => {
      const action = args?.action || 'load_profile';
      const profileRel = args?.profile_path || 'company_profile.json';
      if (action === 'load_profile') {
        const resolved = sandbox.resolve(profileRel, { mustExist: false, allowRoot: true });
        const profile = loadProfile(sandbox, resolved === sandbox.root ? 'company_profile.json' : profileRel);
        return { ok: true, data: profile };
      }
      if (action === 'save_profile') {
        const saved = saveProfile(sandbox, args.profile, profileRel);
        return { ok: true, data: saved };
      }
      if (action === 'import_table') {
        const syn = loadSynonyms(sandbox);
        return { ok: true, data: importTable(syn, args.rows, args.hint_map) };
      }
      if (action === 'refresh_statutory') {
        return { ok: true, data: updateStatutoryCity(sandbox, args.city, args.city_config) };
      }
      throw new Error(`Unsupported action: ${action}`);
    }),

    mk('calc_social_insurance', async (args, { sandbox }) => {
      const stat = loadStatutory(sandbox);
      return calcSocial(stat, args.city, args.base, {
        fund_base: args.fund_base,
        injury_rate: args.injury_rate,
      });
    }),

    mk('calc_cumulative_iit', async (args, { sandbox }) => {
      const stat = loadStatutory(sandbox);
      return calcIIT(
        stat,
        args.cum_income,
        args.cum_social_per,
        args.cum_fund_per,
        args.cum_special,
        args.months,
        args.already_withheld
      );
    }),

    mk('compute_employee_payroll', async (args, { sandbox }) => {
      const stat = loadStatutory(sandbox);
      const res = computePayroll(stat, sandbox, args);
      if (args.out_payslip_path) {
        const dst = sandbox.resolve(args.out_payslip_path, { mustExist: false, allowRoot: false });
        const ps = res.payslip || emitPayslip(res, args.employee_name || '员工');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, ps.csv, 'utf8');
        res.payslip = { ...ps, output_path: sandbox.toRelative(dst) };
      }
      return res;
    }),
  ];
}
