// Bond & Convertible Bond deterministic pricing & clause analytics engine (zero-dep Node ESM).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_SEED_PATH = path.join(__dirname, 'data', 'cb_seed.json');

const r2 = (x) => (Math.round((x + Number.EPSILON) * 100) / 100);
const r4 = (x) => (Math.round((x + Number.EPSILON) * 10000) / 10000);
const num = (v, d = NaN) => {
  if (v === null || v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

export function buildCashflows(couponRates, years, par = 100, redemption = null) {
  if (!Array.isArray(couponRates) || couponRates.length === 0) {
    throw new Error('coupon_rates must be a non-empty numeric array');
  }
  for (const c of couponRates) {
    if (!Number.isFinite(Number(c))) throw new Error(`Invalid non-numeric coupon rate: ${c}`);
  }
  if (!Number.isFinite(years) || years <= 0) {
    throw new Error('years must be a positive finite number');
  }
  if (!Number.isFinite(par) || par <= 0) {
    throw new Error('par must be a positive finite number');
  }
  const cf = [];
  const n = Math.max(1, Math.round(years));
  for (let t = 1; t <= n; t++) {
    const rate = Number(couponRates[Math.min(t - 1, couponRates.length - 1)]);
    let amount = par * (rate / 100);
    if (t === n) amount += (redemption != null && Number.isFinite(redemption) ? redemption : par);
    cf.push({ t, amount: r2(amount) });
  }
  return cf;
}

function pvAt(cf, y) {
  let pv = 0;
  for (const { t, amount } of cf) {
    pv += amount / Math.pow(1 + y, t);
  }
  return pv;
}

// UPSTREAM FIX: verify residual convergence |PV(y) - price| < 1e-4 with robust bracketed bisection fallback
export function solveYTM(price, cf) {
  if (!Number.isFinite(price) || !(price > 0)) {
    throw new Error('bond price must be a positive finite number');
  }
  if (!Array.isArray(cf) || cf.length === 0) {
    throw new Error('cashflows must be non-empty');
  }
  const totalUndiscounted = cf.reduce((s, c) => s + c.amount, 0);
  if (!(totalUndiscounted > 0)) {
    throw new Error('total cashflows must be positive');
  }

  // Attempt Newton-Raphson first
  let y = 0.03;
  for (let i = 0; i < 200; i++) {
    let f = -price, df = 0;
    for (const { t, amount } of cf) {
      const d = Math.pow(1 + y, t);
      f += amount / d;
      df += -t * amount / (d * (1 + y));
    }
    if (Math.abs(f) < 1e-7) return y;
    if (!Number.isFinite(df) || Math.abs(df) < 1e-14) break;
    const step = f / df;
    y -= step;
    if (!Number.isFinite(y) || y <= -0.9999 || y > 1000) break;
    if (Math.abs(step) < 1e-12) break;
  }
  if (Number.isFinite(y) && y > -0.9999 && Math.abs(pvAt(cf, y) - price) < 1e-4) {
    return y;
  }

  // Bracketed bisection fallback on (-0.99999, high) since PV(y) is strictly decreasing in y for positive cashflows
  let lo = -0.99999;
  let hi = 10.0;
  let fLo = pvAt(cf, lo) - price;
  let fHi = pvAt(cf, hi) - price;
  while (fHi > 0 && hi < 1e6) {
    hi *= 2;
    fHi = pvAt(cf, hi) - price;
  }
  if (!(fLo >= 0 && fHi <= 0)) {
    throw new Error(`YTM failed to converge for price=${price} (no root in (-99.999%, ${hi * 100}%])`);
  }
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const fMid = pvAt(cf, mid) - price;
    if (Math.abs(fMid) < 1e-7 || (hi - lo) < 1e-12) {
      if (Math.abs(fMid) < 1e-4) return mid;
      break;
    }
    if (fMid > 0) lo = mid;
    else hi = mid;
  }
  const finalY = (lo + hi) / 2;
  if (Math.abs(pvAt(cf, finalY) - price) >= 1e-4) {
    throw new Error(`YTM residual exceeded tolerance for price=${price}`);
  }
  return finalY;
}

// UPSTREAM FIX: strict guards on price > 0 and y > -1 so Macaulay/modified/convexity never divide by 0 or emit NaN/Infinity
export function riskMetrics(price, cf, y) {
  if (!Number.isFinite(price) || !(price > 0)) {
    throw new Error('bond price must be > 0 for riskMetrics');
  }
  if (!Number.isFinite(y) || !(y > -1)) {
    throw new Error('ytm must be > -100% (decimal y > -1) for riskMetrics');
  }
  let mac = 0, conv = 0;
  for (const { t, amount } of cf) {
    const d = Math.pow(1 + y, t);
    if (!Number.isFinite(d) || d <= 0) throw new Error('Invalid discount factor in riskMetrics');
    const pv = amount / d;
    mac += t * pv;
    conv += t * (t + 1) * pv;
  }
  mac /= price;
  const modified = mac / (1 + y);
  const dv01 = modified * price * 1e-4;
  const convexity = conv / (price * Math.pow(1 + y, 2));
  if (![mac, modified, dv01, convexity].every(Number.isFinite)) {
    throw new Error('Non-finite risk metric computed');
  }
  return { macaulay: r4(mac), modified: r4(modified), dv01: r4(dv01), convexity: r4(convexity) };
}

export function pureBondValue(cf, y) {
  if (!Number.isFinite(y) || !(y > -1)) throw new Error('bond_yield must be > -1');
  return r2(pvAt(cf, y));
}

export function convertMetrics(stockPrice, conversionPrice, par) {
  const ratio = par / conversionPrice;
  const cvRaw = stockPrice * ratio;
  return { conversion_ratio: r4(ratio), conversion_value: r2(cvRaw), _cv_raw: cvRaw };
}

export function clauseFlags(stockPrice, conversionPrice, opt = {}) {
  const dThr = opt.downward_threshold != null ? Number(opt.downward_threshold) : 0.85;
  const cThr = opt.call_threshold != null ? Number(opt.call_threshold) : 1.30;
  const pThr = opt.put_threshold != null ? Number(opt.put_threshold) : 0.70;
  return {
    downward_revision: stockPrice < dThr * conversionPrice,
    forced_redemption: stockPrice >= cThr * conversionPrice,
    put_back: stockPrice < pThr * conversionPrice,
  };
}

export function loadSeed(seedPath = DEFAULT_SEED_PATH) {
  const target = seedPath || DEFAULT_SEED_PATH;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

export function cbAnalytics(p, seedPath = DEFAULT_SEED_PATH) {
  const params = { ...p };
  if (params.code && (params.stock_price == null || params.conversion_price == null)) {
    const seed = loadSeed(seedPath);
    const q = String(params.code).trim().toLowerCase();
    const it = (seed.items || []).find((i) => i.code === params.code || i.code?.toLowerCase() === q || i.name?.toLowerCase() === q);
    if (!it) throw new Error(`Seed item not found: ${params.code}`);
    Object.assign(params, {
      stock_price: it.snapshot?.stock_price,
      conversion_price: it.conversion_price,
      bond_price: it.snapshot?.bond_price,
      par: it.par || 100,
      coupon_rates: it.coupon_rates,
      years_to_maturity: it.years_to_maturity,
      maturity_redemption: it.maturity_redemption,
      ...p,
    });
  }

  const par = num(params.par, 100);
  const stockPrice = num(params.stock_price);
  const conversionPrice = num(params.conversion_price);
  if (!(stockPrice > 0) || !(conversionPrice > 0)) {
    throw new Error('stock_price 与 conversion_price 必须为正');
  }
  const { conversion_ratio, conversion_value, _cv_raw } = convertMetrics(stockPrice, conversionPrice, par);
  if (!(_cv_raw > 0)) {
    throw new Error('computed conversion_value must be positive');
  }

  const out = { par, stock_price: stockPrice, conversion_price: conversionPrice, conversion_ratio, conversion_value };

  const couponRates = Array.isArray(params.coupon_rates) ? params.coupon_rates : null;
  const years = num(params.years_to_maturity, 0);
  const redemption = params.maturity_redemption != null ? num(params.maturity_redemption) : null;
  if (couponRates && couponRates.length > 0 && years > 0) {
    const cf = buildCashflows(couponRates, years, par, redemption);
    out.cashflows = cf;
    const bondYield = params.bond_yield != null ? num(params.bond_yield) : 0.03;
    out.pure_bond_value = pureBondValue(cf, bondYield);
    out.debt_floor = out.pure_bond_value;
    const bondPrice = num(params.bond_price, 0);
    if (bondPrice > 0) {
      try {
        const y = solveYTM(bondPrice, cf);
        out.ytm = r4(y * 100);
        out.ytm_decimal = r4(y);
      } catch (e) {
        out.ytm = null;
        out.ytm_error = String(e.message || e);
      }
    }
  }

  const bondPrice = num(params.bond_price, 0);
  if (bondPrice > 0) {
    out.bond_price = bondPrice;
    // UPSTREAM FIX: use unrounded _cv_raw to prevent penny-stock division-by-zero when r2(cv) === 0
    const premium = (bondPrice - _cv_raw) / _cv_raw;
    out.conversion_premium_rate = r4(premium * 100);
    out.parity_premium_rate = r4(((conversionPrice - stockPrice) / stockPrice) * 100);
    out.double_low = r2(bondPrice + premium * 100);
  }

  out.clause_flags = clauseFlags(stockPrice, conversionPrice, params);
  return out;
}

export function cbLookup(p, seedPath = DEFAULT_SEED_PATH) {
  const seed = loadSeed(seedPath);
  const q = String(p.query || '').trim().toLowerCase();
  const item = (seed.items || []).find((it) =>
    it.code === p.query || it.name === p.query ||
    it.code?.toLowerCase() === q || it.name?.toLowerCase() === q
  );
  if (!item) return { found: false, query: p.query };
  const terms = {
    code: item.code, name: item.name, conversion_price: item.conversion_price, par: item.par || 100,
    maturity_date: item.maturity_date, coupon_rates: item.coupon_rates, maturity_redemption: item.maturity_redemption,
  };
  let analytics = null;
  if (item.snapshot && item.snapshot.stock_price && item.snapshot.bond_price) {
    try {
      analytics = cbAnalytics({
        stock_price: item.snapshot.stock_price, conversion_price: item.conversion_price,
        bond_price: item.snapshot.bond_price, par: item.par || 100,
        coupon_rates: item.coupon_rates, years_to_maturity: item.years_to_maturity,
        maturity_redemption: item.maturity_redemption,
      }, seedPath);
    } catch (e) { analytics = { error: String(e.message || e) }; }
  }
  return { found: true, as_of: seed.as_of, terms, snapshot: item.snapshot || null, analytics };
}

export function cbScreen(p, seedPath = DEFAULT_SEED_PATH) {
  const seed = loadSeed(seedPath);
  const maxPremium = p.max_premium_rate != null ? num(p.max_premium_rate) : Infinity;
  const maxPrice = p.max_bond_price != null ? num(p.max_bond_price) : Infinity;
  const minYTM = p.min_ytm != null ? num(p.min_ytm) : -Infinity;
  const belowDownward = Boolean(p.only_below_downward);
  const rows = [];
  for (const it of (seed.items || [])) {
    if (!it.snapshot || !it.snapshot.stock_price || !it.snapshot.bond_price) continue;
    let a;
    try {
      a = cbAnalytics({
        stock_price: it.snapshot.stock_price, conversion_price: it.conversion_price,
        bond_price: it.snapshot.bond_price, par: it.par || 100,
        coupon_rates: it.coupon_rates, years_to_maturity: it.years_to_maturity,
        maturity_redemption: it.maturity_redemption,
      }, seedPath);
    } catch { continue; }
    if (a.conversion_premium_rate > maxPremium) continue;
    if (a.bond_price > maxPrice) continue;
    if (a.ytm != null && a.ytm < minYTM) continue;
    if (belowDownward && !a.clause_flags.downward_revision) continue;
    rows.push({
      code: it.code, name: it.name, bond_price: a.bond_price, conversion_premium_rate: a.conversion_premium_rate,
      ytm: a.ytm, double_low: a.double_low, debt_floor: a.debt_floor,
      downward_revision: a.clause_flags.downward_revision,
    });
  }
  rows.sort((x, y) => (x.double_low || 1e9) - (y.double_low || 1e9));
  return { as_of: seed.as_of, count: rows.length, rows };
}

export function bondYTM(p) {
  const par = num(p.par, 100);
  const price = num(p.price);
  const couponRates = Array.isArray(p.coupon_rates) ? p.coupon_rates : null;
  const years = num(p.years, 0);
  const redemption = p.redemption != null ? num(p.redemption) : null;
  if (!couponRates || !(years > 0)) throw new Error('需要 coupon_rates 与 years');
  const cf = buildCashflows(couponRates, years, par, redemption);
  const y = solveYTM(price, cf);
  return { price, ytm: r4(y * 100), ytm_decimal: r4(y), cashflows: cf };
}

export function bondMetrics(p) {
  const par = num(p.par, 100);
  const price = num(p.price);
  const ytmPct = num(p.ytm);
  if (!Number.isFinite(price) || !(price > 0)) throw new Error('bond price must be > 0');
  if (!Number.isFinite(ytmPct) || !(ytmPct > -100)) throw new Error('ytm must be > -100%');
  const y = ytmPct / 100;
  let cf;
  if (Array.isArray(p.cashflows) && p.cashflows.length) {
    cf = p.cashflows.map((c) => ({ t: num(c.t), amount: num(c.amount) }));
  } else {
    const couponRates = Array.isArray(p.coupon_rates) ? p.coupon_rates : null;
    const years = num(p.years, 0);
    const redemption = p.redemption != null ? num(p.redemption) : null;
    if (!couponRates || !(years > 0)) throw new Error('需要 cashflows 或 coupon_rates+years');
    cf = buildCashflows(couponRates, years, par, redemption);
  }
  const m = riskMetrics(price, cf, y);
  return { price, ytm: r4(y * 100), ...m, cashflows: cf };
}

export function bondCashflow(p) {
  const par = num(p.par, 100);
  const couponRates = Array.isArray(p.coupon_rates) ? p.coupon_rates : null;
  const years = num(p.years, 0);
  const redemption = p.redemption != null ? num(p.redemption) : null;
  if (!couponRates || !(years > 0)) throw new Error('需要 coupon_rates 与 years');
  return { par, years, redemption: redemption ?? par, cashflows: buildCashflows(couponRates, years, par, redemption) };
}
