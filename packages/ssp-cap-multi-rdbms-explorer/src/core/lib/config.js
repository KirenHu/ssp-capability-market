/**
 * Plugin configuration: defaults, normalization, and connection resolution.
 *
 * The plugin accepts two equally valid connection styles:
 *   1. named connections in plugin config (`connections: { shop: {...} }`),
 *   2. an ad-hoc `url` argument on every tool call.
 *
 * Nothing here talks to a database; it only turns loosely typed YAML/JSON into
 * one normalized descriptor so the drivers can stay small.
 * @module ssp-multi-rdbms-explorer/config
 */

const DRIVERS = ['sqlite', 'mysql', 'sqlserver'];

const DRIVER_ALIASES = new Map([
  ['sqlite', 'sqlite'],
  ['sqlite3', 'sqlite'],
  ['mysql', 'mysql'],
  ['mariadb', 'mysql'],
  ['sqlserver', 'sqlserver'],
  ['mssql', 'sqlserver'],
  ['sql-server', 'sqlserver'],
]);

const DEFAULTS = Object.freeze({
  connections: {},
  defaultConnection: undefined,
  /** Hard row cap for db_query and table samples. */
  maxRows: 500,
  /** Guard rail for multi-table tools. */
  maxTables: 200,
  /** Guard rail for one table's column report. */
  maxColumnsPerTable: 80,
  /** During profiling, scan at most this many rows in full. */
  profileRows: 20000,
  /** When a table is larger than profileRows, sample this many rows. */
  autoSampleRows: 5000,
  /** Number of most frequent values reported per column. */
  topValues: 10,
  /** Upper bound on heuristic relationship candidates evaluated per call. */
  relationshipPairs: 150,
  /** Rows read from each side when measuring value overlap. */
  overlapRows: 5000,
  /** Minimum score (0..1) for an inferred relationship. */
  minConfidence: 0.45,
  /** Master switch for db_query. */
  allowQuery: true,
  /** Display cap for sample rows in db_profile. */
  sampleRows: 5,
  /** Read-only database handles wherever the driver supports them. */
  readOnly: true,
});

const NUMERIC_KEYS = [
  'maxRows',
  'maxTables',
  'maxColumnsPerTable',
  'profileRows',
  'autoSampleRows',
  'topValues',
  'relationshipPairs',
  'overlapRows',
  'sampleRows',
];

/**
 * Expand `${VAR}` and `${VAR:-fallback}` references in a string. Values are
 * read at call time so a long-running SSP process picks up rotated secrets
 * without a restart.
 * @param {string} value - raw configured string.
 * @param {NodeJS.ProcessEnv} [env] - environment to read.
 * @returns {string} expanded string.
 */
export function expandEnv(value, env = process.env) {
  if (typeof value !== 'string' || !value.includes('$')) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name, fallback) => {
    const found = env[name];
    if (found !== undefined && found !== '') return found;
    if (fallback !== undefined) return fallback;
    throw new Error(`environment variable ${name} is referenced by the connection but is not set`);
  });
}

/**
 * Normalize the loader-supplied configuration object.
 * @param {unknown} raw - service configuration object.
 * @returns {typeof DEFAULTS & {connections: Record<string, object>}} normalized settings.
 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const settings = { ...DEFAULTS };

  for (const key of NUMERIC_KEYS) {
    if (input[key] === undefined || input[key] === null) continue;
    const value = Number(input[key]);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`db-explorer config: ${key} must be a non-negative integer`);
    }
    settings[key] = value;
  }
  if (settings.maxRows < 1) settings.maxRows = 1;
  if (settings.topValues < 1) settings.topValues = 1;
  if (settings.autoSampleRows < 1) settings.autoSampleRows = 1;

  if (typeof input.allowQuery === 'boolean') settings.allowQuery = input.allowQuery;
  if (typeof input.readOnly === 'boolean') settings.readOnly = input.readOnly;
  if (typeof input.defaultConnection === 'string' && input.defaultConnection.trim()) {
    settings.defaultConnection = input.defaultConnection.trim();
  }
  settings.connections = normalizeConnections(input.connections);
  if (settings.minConfidence === undefined || input.minConfidence === undefined) {
    settings.minConfidence = DEFAULTS.minConfidence;
  } else {
    const confidence = Number(input.minConfidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error('db-explorer config: minConfidence must be a number between 0 and 1');
    }
    settings.minConfidence = confidence;
  }

  if (settings.defaultConnection && !settings.connections[settings.defaultConnection]) {
    throw new Error(
      `db-explorer config: defaultConnection ${JSON.stringify(settings.defaultConnection)} is not defined under connections ` +
        `(available: ${Object.keys(settings.connections).join(', ') || 'none'})`,
    );
  }
  return settings;
}

/**
 * Validate the deployment's named connections. Unknown top-level fields are
 * preserved so driver-specific options remain available.
 * @param {unknown} raw - configured connections map.
 * @returns {Record<string, object>} normalized named connections.
 */
export function normalizeConnections(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('db-explorer config: connections must be a mapping of name to connection settings');
  }
  /** @type {Record<string, object>} */
  const result = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`db-explorer config: connection ${JSON.stringify(name)} must be an object`);
    }
    result[name] = { ...value };
  }
  return result;
}

/**
 * Map a user-facing driver alias onto a canonical driver name.
 * @param {unknown} value - driver name from config or URL.
 * @returns {string | undefined} canonical name.
 */
export function canonicalDriver(value) {
  if (typeof value !== 'string') return undefined;
  return DRIVER_ALIASES.get(value.trim().toLowerCase());
}

/**
 * Pick the connection a tool call should use.
 *
 * Precedence: an explicit ad-hoc URL, then an explicitly named connection,
 * then `defaultConnection`, then the only configured connection. An empty
 * configuration is a user error with an actionable message.
 * @param {ReturnType<typeof normalizeConfig>} settings - normalized plugin config.
 * @param {{connection?: string, url?: string}} args - tool arguments.
 * @returns {object} one normalized connection descriptor with a display label.
 */
export function resolveConnection(settings, args = {}) {
  const explicitUrl = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
  if (explicitUrl) {
    return normalizeConnection({ url: explicitUrl }, 'ad-hoc');
  }

  const requested = typeof args.connection === 'string' && args.connection.trim() ? args.connection.trim() : undefined;
  const name = requested ?? settings.defaultConnection;
  if (name) {
    const raw = settings.connections[name];
    if (!raw) {
      const available = Object.keys(settings.connections);
      throw new Error(
        `unknown connection ${JSON.stringify(name)}; configured connections: ${available.length ? available.join(', ') : 'none'}. ` +
          'Pass connection parameters directly via tool input or a `url` argument.',
      );
    }
    return normalizeConnection(raw, name);
  }

  const names = Object.keys(settings.connections);
  if (names.length === 1) return normalizeConnection(settings.connections[names[0]], names[0]);
  throw new Error(
    names.length === 0
      ? 'no database connection configured; pass a `url` argument or configure `connections` on the db-explorer plugin row'
      : `multiple connections are configured (${names.join(', ')}); pass the \`connection\` argument or set defaultConnection`,
  );
}

/**
 * Normalize one connection descriptor, parsing a DSN when present.
 * @param {object} raw - configured connection or `{ url }` ad-hoc descriptor.
 * @param {string} label - display name used in results and errors.
 * @returns {object} normalized descriptor.
 */
export function normalizeConnection(raw, label = 'connection') {
  const input = raw && typeof raw === 'object' ? { ...raw } : {};
  const url = typeof input.url === 'string' && input.url.trim() ? expandEnv(input.url.trim()) : undefined;

  let descriptor;
  if (url) {
    descriptor = parseConnectionUrl(url);
  } else {
    descriptor = { ...input };
  }

  const driver = canonicalDriver(descriptor.driver ?? input.driver ?? (url ? undefined : 'sqlite'));
  if (!driver) {
    throw new Error(
      `connection ${JSON.stringify(label)}: unknown driver ${JSON.stringify(descriptor.driver ?? input.driver)}; ` +
        `supported drivers: ${DRIVERS.join(', ')}`,
    );
  }

  const password =
    input.passwordEnv !== undefined
      ? expandEnv(`\${${String(input.passwordEnv).replace(/[^A-Za-z0-9_]/g, '')}}`)
      : expandEnv(descriptor.password ?? input.password ?? '');

  /** @type {Record<string, any>} */
  const connection = {
    ...input,
    ...descriptor,
    driver,
    label,
    password: password || undefined,
    ...(url ? { url } : {}),
  };

  if (driver === 'sqlite') {
    const path =
      connection.path ??
      connection.database ??
      (url ? sqlitePathFromUrl(url) : undefined);
    if (!path) {
      throw new Error(`connection ${JSON.stringify(label)}: a SQLite path or url is required`);
    }
    connection.path = String(path);
    delete connection.database;
  } else {
    if (!connection.database && driver !== 'sqlserver') {
      throw new Error(`connection ${JSON.stringify(label)}: a database name is required for ${driver}`);
    }
    if (!connection.host) {
      throw new Error(`connection ${JSON.stringify(label)}: a host is required for ${driver}`);
    }
    connection.port = Number(connection.port) || defaultPort(driver);
  }

  connection.ssl = normalizeSsl(connection.ssl ?? connection.sslmode);
  connection.options = {
    ...(input.options && typeof input.options === 'object' ? input.options : {}),
    ...(descriptor.options && typeof descriptor.options === 'object' ? descriptor.options : {}),
  };
  return connection;
}

/**
 * Parse client URLs (`postgres://`, `mysql://`, `mssql://`, `oracle://`,
 * `sqlite:`/`file:`). Query parameters are preserved as `options`.
 * @param {string} raw - connection URL.
 * @returns {object} driver descriptor without the DSN.
 */
export function parseConnectionUrl(raw) {
  const trimmed = raw.trim();
  if (/^(sqlite3?|file):/i.test(trimmed)) {
    return { driver: 'sqlite', path: sqlitePathFromUrl(trimmed) };
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    // A bare filesystem path is accepted as SQLite for convenience.
    return { driver: 'sqlite', path: trimmed };
  }

  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const driver = canonicalDriver(scheme);
  if (!driver || driver === 'sqlite') {
    return { driver: 'sqlite', path: trimmed };
  }

  const options = Object.fromEntries(url.searchParams.entries());
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const descriptor = {
    driver,
    host: url.hostname || undefined,
    port: url.port ? Number(url.port) : undefined,
    user: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database: database || undefined,
    options,
  };

  if (options.schema) descriptor.schema = options.schema;
  if (options.sslmode) descriptor.ssl = options.sslmode;
  if (options.ssl === 'true' || options.ssl === '1') descriptor.ssl = true;
  if (options.ssl === 'false' || options.ssl === '0') descriptor.ssl = false;
  if (options.trustServerCertificate === 'true') descriptor.ssl = { rejectUnauthorized: false };
  return descriptor;
}

/**
 * Extract a filesystem path from a SQLite URL. Accepts `sqlite:demo.db`,
 * `sqlite:///abs/demo.db`, `sqlite://demo.db`, `file:demo.db`, and
 * `sqlite::memory:`.
 * @param {string} raw - SQLite URL.
 * @returns {string} filesystem path or `:memory:`.
 */
export function sqlitePathFromUrl(raw) {
  let value = String(raw).trim();
  if (/^sqlite3?:/i.test(value)) value = value.replace(/^sqlite3?:/i, '');
  else if (/^file:/i.test(value)) value = value.replace(/^file:/i, '');
  if (value.startsWith('//')) value = value.slice(2);
  if (value.startsWith('/') && raw.startsWith('sqlite:///')) {
    // sqlite:///abs/path -> /abs/path (the two slashes above stripped to one)
    value = `/${value.replace(/^\/+/, '')}`;
  }
  if (!value) throw new Error(`invalid SQLite URL ${JSON.stringify(raw)}`);
  return value;
}

/** @param {string} driver - canonical driver name. */
function defaultPort(driver) {
  switch (driver) {
    case 'postgres':
      return 5432;
    case 'mysql':
      return 3306;
    case 'sqlserver':
      return 1433;
    case 'oracle':
      return 1521;
    default:
      return undefined;
  }
}

/** @param {unknown} value - configured SSL setting. */
function normalizeSsl(value) {
  if (value === true || value === false || value === undefined || value === null) return value;
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'true' || lower === 'require' || lower === 'required') return { rejectUnauthorized: false };
    if (lower === 'false' || lower === 'disable' || lower === 'disabled') return false;
    if (lower === 'verify-full' || lower === 'verify-ca') return { rejectUnauthorized: true };
    return value;
  }
  return value;
}

/**
 * A connection summary safe to show the model: no user, password, or DSN.
 * @param {object} connection - normalized descriptor.
 * @returns {object} redacted summary.
 */
export function describeConnection(connection) {
  return {
    name: connection.label,
    driver: connection.driver,
    ...(connection.driver === 'sqlite'
      ? { path: connection.path }
      : {
          host: connection.host,
          port: connection.port,
          database: connection.database,
          ...(connection.schema ? { schema: connection.schema } : {}),
          ssl: Boolean(connection.ssl),
        }),
  };
}

/**
 * Remove credentials a driver may have echoed in an error message.
 * @param {unknown} error - thrown value.
 * @param {object} [connection] - active connection.
 * @returns {string} safe message.
 */
export function sanitizeError(error, connection) {
  let message = error instanceof Error ? error.message : String(error);
  if (connection?.password) message = message.split(connection.password).join('***');
  message = message.replace(/:\/\/([^:/@\s]+):([^@/\s]+)@/g, '://$1:***@');
  return message;
}

export { DEFAULTS, DRIVERS };
