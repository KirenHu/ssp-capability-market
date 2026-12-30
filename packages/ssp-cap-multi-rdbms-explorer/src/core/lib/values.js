/**
 * Value normalization and coarse SQL type classification shared by the
 * analysis engine and the five drivers.
 * @module ssp-multi-rdbms-explorer/values
 */

const NUMBER_TYPES = [
  'int',
  'integer',
  'tinyint',
  'smallint',
  'mediumint',
  'bigint',
  'decimal',
  'numeric',
  'number',
  'float',
  'double',
  'real',
  'money',
  'smallmoney',
  'serial',
  'bigserial',
  'dec',
  'fixed',
  'binary_float',
  'binary_double',
];

const STRING_TYPES = [
  'char',
  'varchar',
  'nvarchar',
  'nchar',
  'text',
  'ntext',
  'tinytext',
  'mediumtext',
  'longtext',
  'clob',
  'nclob',
  'character',
  'character varying',
  'string',
  'uuid',
  'uniqueidentifier',
  'enum',
  'set',
  'json',
  'jsonb',
  'xml',
  'citext',
  'rowid',
];

const DATE_TYPES = [
  'date',
  'time',
  'datetime',
  'datetime2',
  'smalldatetime',
  'timestamp',
  'timestamptz',
  'timestamp with time zone',
  'timestamp without time zone',
  'time with time zone',
  'time without time zone',
  'interval',
  'year',
];

const BOOLEAN_TYPES = ['bool', 'boolean', 'bit'];

const BINARY_TYPES = ['blob', 'tinyblob', 'mediumblob', 'longblob', 'bytea', 'binary', 'varbinary', 'image', 'raw', 'long raw', 'file'];

/**
 * Classify a dialect type name into one of the engine's coarse families.
 * @param {string} type - database type, e.g. `varchar(255)` or `NUMBER(10,2)`.
 * @returns {'number'|'string'|'date'|'boolean'|'binary'|'other'} family.
 */
export function typeFamily(type) {
  const raw = String(type ?? '').toLowerCase().replace(/\(.*$/, '').trim();
  if (!raw) return 'other';
  const base = raw.split(/\s+/)[0];
  if (NUMBER_TYPES.includes(base) || /\b(int|numeric|decimal|double|float|real|money)\b/.test(raw)) return 'number';
  if (DATE_TYPES.includes(raw) || DATE_TYPES.includes(base) || /^(timestamp|datetime|date|time)\b/.test(raw)) return 'date';
  if (BOOLEAN_TYPES.includes(base)) return 'boolean';
  if (BINARY_TYPES.includes(raw) || BINARY_TYPES.includes(base) || /(blob|binary)/.test(raw)) return 'binary';
  if (STRING_TYPES.includes(raw) || STRING_TYPES.includes(base) || /(char|text|clob|json|uuid|enum)/.test(raw)) return 'string';
  return 'other';
}

/**
 * Convert one driver value into lossless JSON: dates become ISO strings,
 * bigints become digits, buffers become short hex previews, and LOB-like
 * objects become readable strings.
 * @param {unknown} value - raw driver value.
 * @returns {unknown} JSON-safe value.
 */
export function normalizeValue(value) {
  if (value === null || value === undefined) return null;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    if (type === 'number' && !Number.isFinite(value)) return String(value);
    return value;
  }
  if (type === 'bigint') {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? numeric : value.toString();
  }
  if (type === 'symbol' || type === 'function') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    const preview = Array.from(bytes.subarray(0, 24), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return bytes.length > 24 ? `0x${preview}... (${bytes.length} bytes)` : `0x${preview}`;
  }
  if (typeof value === 'object') {
    if (typeof value.toJSON === 'function') {
      try {
        return normalizeValue(value.toJSON());
      } catch {
        /* fall through */
      }
    }
    if (typeof value.getData === 'function') return '[LOB]';
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * Normalize every value in one row object.
 * @param {Record<string, unknown>} row - raw row.
 * @returns {Record<string, unknown>} normalized row.
 */
export function normalizeRow(row) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(row ?? {})) out[key] = normalizeValue(value);
  return out;
}

/**
 * Normalize a result set.
 * @param {Record<string, unknown>[]} rows - raw rows.
 * @returns {Record<string, unknown>[]} normalized rows.
 */
export function normalizeRows(rows) {
  return (rows ?? []).map(normalizeRow);
}

/**
 * A stable, type-aware key for distinct/value-count bookkeeping.
 * @param {unknown} value - normalized value.
 * @returns {string} stable key.
 */
export function valueKey(value) {
  if (value === null) return 'null:';
  if (typeof value === 'string') return `s:${value}`;
  if (typeof value === 'number') return `n:${Object.is(value, -0) ? 0 : value}`;
  if (typeof value === 'boolean') return `b:${value}`;
  if (typeof value === 'object') {
    try {
      return `o:${JSON.stringify(value)}`;
    } catch {
      return `o:${String(value)}`;
    }
  }
  return `${typeof value}:${String(value)}`;
}

/**
 * Coerce a count returned as a bigint string by a driver.
 * @param {unknown} value - raw count value.
 * @returns {number} best-effort integer count.
 */
export function toCount(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return Number(value);
  const text = String(value).replace(/,/g, '').trim();
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Coerce a possibly-string numeric aggregate.
 * @param {unknown} value - raw value.
 * @returns {number | null} numeric value or null.
 */
export function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
