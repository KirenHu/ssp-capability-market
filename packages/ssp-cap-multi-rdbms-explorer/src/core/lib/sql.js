/**
 * SQL text utilities shared by every driver: identifier/literal quoting and
 * the read-only guard used by the `db_query` tool.
 * @module ssp-multi-rdbms-explorer/sql
 */

const FORBIDDEN = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'UPSERT',
  'REPLACE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'PRAGMA',
  'REINDEX',
  'ANALYZE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'DBCC',
  'BACKUP',
  'RESTORE',
  'SHUTDOWN',
  'KILL',
  'COPY',
  'INTO',
  'SET',
  'USE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'LOCK',
  'UNLOCK',
  'LOAD',
  'IMPORT',
  'EXPORT',
];

const FORBIDDEN_PHRASES = [
  ['FOR', 'UPDATE'],
  ['FOR', 'SHARE'],
  ['LOCK', 'IN', 'SHARE', 'MODE'],
];

/**
 * Quote one SQL identifier using the dialect's delimiter.
 * @param {'double'|'backtick'|'bracket'} style - delimiter family.
 * @param {string} name - raw identifier.
 * @returns {string} safely quoted identifier.
 */
export function quoteIdent(style, name) {
  const value = String(name);
  switch (style) {
    case 'backtick':
      return `\`${value.replace(/`/g, '``')}\``;
    case 'bracket':
      return `[${value.replace(/]/g, ']]')}]`;
    case 'double':
    default:
      return `"${value.replace(/"/g, '""')}"`;
  }
}

/**
 * Quote a string literal. Values are only used where the dialect cannot bind a
 * parameter (e.g. inside DDL-ish introspection helpers); callers must still
 * prefer bound parameters.
 * @param {string} value - raw string.
 * @returns {string} single-quoted literal.
 */
export function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Quote `schema.table`, omitting the schema when empty.
 * @param {'double'|'backtick'|'bracket'} style - delimiter family.
 * @param {string} schema - schema/owner name.
 * @param {string} table - table/view name.
 * @returns {string} qualified quoted name.
 */
export function quoteQualified(style, schema, table) {
  const name = quoteIdent(style, table);
  return schema ? `${quoteIdent(style, schema)}.${name}` : name;
}

/**
 * Remove comments, string literals, and quoted identifiers while preserving
 * token boundaries. The result is only used for keyword scanning; it is not
 * executable SQL.
 * @param {string} sql - raw SQL.
 * @returns {string} noise-free SQL.
 */
export function scrubSql(sql) {
  let out = '';
  let i = 0;
  const text = String(sql);
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === close) {
          if (ch !== '[' && text[i + 1] === close) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Tokenize scrubbed SQL into upper-cased words and punctuation.
 * @param {string} sql - raw SQL.
 * @returns {string[]} tokens.
 */
export function tokenizeSql(sql) {
  return scrubSql(sql)
    .toUpperCase()
    .split(/[^A-Z0-9_$]+/)
    .filter(Boolean);
}

/**
 * Assert that a statement is a single, read-only SELECT/WITH query.
 *
 * This is a guard rail, not a security boundary: database credentials should
 * themselves be read-only. It rejects multiple statements, DML/DDL keywords,
 * transaction control, and locking clauses.
 * @param {string} sql - candidate statement.
 * @returns {string} normalized statement without a trailing semicolon.
 * @throws {Error} when the statement is empty or not read-only.
 */
export function assertReadOnlySql(sql) {
  const trimmed = String(sql ?? '').trim();
  if (!trimmed) throw new Error('sql must be a non-empty SELECT or WITH statement');

  const withoutTrailing = trimmed.replace(/[\s;]+$/g, '');
  const scrubbed = scrubSql(withoutTrailing);
  if (scrubbed.includes(';')) {
    throw new Error('only one SQL statement is allowed (multiple statements are rejected)');
  }

  const tokens = tokenizeSql(withoutTrailing);
  if (tokens.length === 0) throw new Error('sql must contain a SELECT or WITH statement');
  if (tokens[0] !== 'SELECT' && tokens[0] !== 'WITH') {
    throw new Error(`read-only SQL must start with SELECT or WITH (got ${tokens[0]})`);
  }

  const upperTokens = scrubbed.toUpperCase().match(/[A-Z_][A-Z0-9_$]*/g) ?? [];
  for (const phrase of FORBIDDEN_PHRASES) {
    for (let index = 0; index + phrase.length <= upperTokens.length; index += 1) {
      if (phrase.every((word, offset) => upperTokens[index + offset] === word)) {
        throw new Error(`read-only SQL cannot contain ${phrase.join(' ')}`);
      }
    }
  }
  const found = FORBIDDEN.find((keyword) => upperTokens.includes(keyword));
  if (found) {
    throw new Error(`read-only SQL cannot contain the ${found} keyword`);
  }
  return withoutTrailing;
}

/**
 * Wrap a read-only query in the dialect's row-limiting construct.
 * @param {string} sql - validated SELECT/WITH statement.
 * @param {'limit'|'top'|'rownum'|'fetch'} family - limit strategy.
 * @param {number} limit - maximum rows.
 * @returns {string} wrapped SQL.
 */
export function applyRowLimit(sql, family, limit) {
  const n = Math.max(1, Math.floor(limit));
  switch (family) {
    case 'top':
      return `SELECT TOP (${n}) * FROM (${sql}) AS ssp_query`;
    case 'rownum':
      return `SELECT * FROM (${sql}) ssp_query WHERE ROWNUM <= ${n}`;
    case 'fetch':
      return `SELECT * FROM (${sql}) ssp_query FETCH FIRST ${n} ROWS ONLY`;
    case 'limit':
    default:
      return `SELECT * FROM (${sql}) AS ssp_query LIMIT ${n}`;
  }
}

export { FORBIDDEN, FORBIDDEN_PHRASES };
