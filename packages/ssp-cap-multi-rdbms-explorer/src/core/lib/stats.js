/**
 * Distribution math for one column. Everything here works on the rows the
 * engine actually read (a full table or a sample), so the caller must record
 * whether the numbers are exact or approximate.
 * @module ssp-multi-rdbms-explorer/stats
 */

import { typeFamily, valueKey } from './values.js';

/**
 * Compute distribution statistics for one column.
 * @param {unknown[]} values - normalized column values (including nulls).
 * @param {object} options - analysis options.
 * @param {string} [options.type] - database type name.
 * @param {number} [options.topN] - number of most frequent values.
 * @param {number} [options.histogramBuckets] - numeric histogram bucket count (0 disables).
 * @returns {object} column profile.
 */
export function profileColumn(values, options = {}) {
  const topN = Math.max(1, options.topN ?? 10);
  const family = options.family ?? typeFamily(options.type);
  const total = values.length;
  let nullCount = 0;
  let nonNull = 0;
  /** @type {Map<string, {value: unknown, count: number}>} */
  const frequencies = new Map();
  /** @type {number[]} */
  const numeric = [];
  /** @type {number[]} */
  const lengths = [];
  /** @type {unknown[]} */
  const comparable = [];

  for (const value of values) {
    if (value === null || value === undefined) {
      nullCount += 1;
      continue;
    }
    nonNull += 1;
    const key = valueKey(value);
    const entry = frequencies.get(key);
    if (entry) entry.count += 1;
    else frequencies.set(key, { value, count: 1 });

    if (family === 'number' && typeof value === 'number' && Number.isFinite(value)) {
      numeric.push(value);
      comparable.push(value);
    } else if (family === 'date' && typeof value === 'string') {
      comparable.push(value);
    } else if (family === 'string' && typeof value === 'string') {
      lengths.push(value.length);
      comparable.push(value);
    } else if (typeof value === 'number' || typeof value === 'string') {
      comparable.push(value);
    }
  }

  const distinct = frequencies.size;
  let topValues = [...frequencies.values()]
    .sort((a, b) => b.count - a.count || compareValues(a.value, b.value))
    .slice(0, topN)
    .map((entry) => ({
      value: entry.value,
      count: entry.count,
      ratio: nonNull > 0 ? round(entry.count / nonNull, 4) : 0,
    }));
  // A column where every value occurs once (IDs, emails, SKUs) has no useful
  // "most frequent" story; omit the noise from the report.
  if (nonNull >= 10 && distinct === nonNull) topValues = [];

  const summary = {
    count: total,
    nonNull,
    nullCount,
    nullRatio: total > 0 ? round(nullCount / total, 4) : 0,
    distinct,
    distinctRatio: nonNull > 0 ? round(distinct / nonNull, 4) : 0,
    topValues,
    allNull: total > 0 && nonNull === 0,
    constant: nonNull > 0 && distinct === 1,
    typeFamily: family,
  };

  if (comparable.length > 0) {
    const sorted = [...comparable].sort(compareValues);
    summary.min = sorted[0];
    summary.max = sorted[sorted.length - 1];
  }

  if (numeric.length > 0) {
    numeric.sort((a, b) => a - b);
    const sum = numeric.reduce((acc, value) => acc + value, 0);
    const mean = sum / numeric.length;
    const variance = numeric.reduce((acc, value) => acc + (value - mean) ** 2, 0) / numeric.length;
    summary.mean = round(mean, 6);
    summary.stdDev = round(Math.sqrt(variance), 6);
    summary.p25 = quantile(numeric, 0.25);
    summary.p50 = quantile(numeric, 0.5);
    summary.p75 = quantile(numeric, 0.75);
    summary.p90 = quantile(numeric, 0.9);
    summary.sum = round(sum, 6);
    if ((options.histogramBuckets ?? 0) > 0 && summary.min !== summary.max && distinct > 8) {
      summary.histogram = histogram(numeric, options.histogramBuckets ?? 8);
    }
  } else if (lengths.length > 0) {
    summary.length = {
      min: lengths.reduce((min, value) => Math.min(min, value), Infinity),
      max: lengths.reduce((max, value) => Math.max(max, value), -Infinity),
      avg: round(lengths.reduce((acc, value) => acc + value, 0) / lengths.length, 2),
    };
  }

  return summary;
}

/**
 * Build a simple equal-width histogram.
 * @param {number[]} sorted - ascending finite numbers.
 * @param {number} buckets - bucket count.
 * @returns {{from: number, to: number, count: number}[]} histogram.
 */
export function histogram(sorted, buckets = 8) {
  if (sorted.length === 0) return [];
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (min === max) return [{ from: min, to: max, count: sorted.length }];
  const width = (max - min) / buckets;
  const counts = Array.from({ length: buckets }, () => 0);
  for (const value of sorted) {
    let index = Math.floor((value - min) / width);
    if (index >= buckets) index = buckets - 1;
    if (index < 0) index = 0;
    counts[index] += 1;
  }
  return counts.map((count, index) => ({
    from: round(min + index * width, 6),
    to: round(index === buckets - 1 ? max : min + (index + 1) * width, 6),
    count,
  }));
}

/**
 * Linear-interpolated quantile (same convention as most SQL engines).
 * @param {number[]} sorted - ascending values.
 * @param {number} q - quantile in [0,1].
 * @returns {number} quantile.
 */
export function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const weight = position - lower;
  return round(sorted[lower] * (1 - weight) + sorted[upper] * weight, 6);
}

/**
 * Compare two normalized values for min/max and top-value tie breaks.
 * @param {unknown} a - left value.
 * @param {unknown} b - right value.
 * @returns {number} sort order.
 */
export function compareValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Round a number without producing `-0` or long floating tails.
 * @param {number} value - number to round.
 * @param {number} digits - decimal places.
 * @returns {number} rounded number.
 */
export function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  const result = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * Human-readable byte size.
 * @param {number|null} bytes - byte count.
 * @returns {string} formatted size.
 */
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

/**
 * Human-readable count.
 * @param {number|null} value - count.
 * @returns {string} formatted count.
 */
export function formatCount(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return Math.round(value).toLocaleString('en-US');
}
