/**
 * The permission policy engine: one resource set in, one decision out.
 *
 * Two modes, both driven by the same normalised resource set:
 *
 * - `blacklist` — an absent policy means allow; a hit on a local or remote
 *   blacklist means deny. The default for everyday AI 问数.
 * - `whitelist_emulate` — an absent grant means deny; only a resource the
 *   policy centre granted survives. No blacklist expansion, so no performance
 *   cliff on a large deployment.
 *
 * Offline Pool-A evaluation enforces strictly against caller-supplied local
 * policy rules with zero remote network calls.
 *
 * @module ssp-cap-sql-ast-security-firewall/src/core/policy
 */

/** A merged view of every policy source for one decision. */
export class Policy {
  /**
   * @param options security mode, forbidden tables/columns, and granted sets.
   */
  constructor(options) {
    this.securityMode = options.securityMode === 'whitelist_emulate' ? 'whitelist_emulate' : 'blacklist'
    this.forbiddenTables = new Set(options.forbiddenTables ?? [])
    this.forbiddenColumns = new Set(options.forbiddenColumns ?? [])
    this.grantedTables = new Set(options.grantedTables ?? [])
    this.grantedColumns = new Set(options.grantedColumns ?? [])
    this.policySource = options.policySource ?? 'local'
    /**
     * Whether a grant written as a bare table name may reach a qualified
     * resource.
     *
     * Off keeps the historical tolerance: `grant=user` admits `demo.user` AND
     * `mysql.user`. On restricts a bare grant to bare references, so one entry
     * cannot open the same-named table in every database. Qualified grants
     * (`demo.user`) behave identically either way — this only governs the
     * ambiguous case where the operator never said which database they meant.
     */
    this.strictDatabaseQualification = options.strictDatabaseQualification === true
    /** `local` + `remote`, or `unavailable` when the remote fetch failed closed. */
    this.remoteState = options.remoteState ?? 'absent'
  }
  /**
   * Whether a resource string is covered by any entry in `entries`.
   *
   * Three matching rules, because a statement and a policy rarely agree on how
   * much of the name to write:
   *
   * 1. **Exact** — same dotted string.
   * 2. **Prefix** — `db.admin` governs `db.admin.col`, so one table entry also
   *    forbids its columns.
   * 3. **Suffix / placeholder** — `admin` matches `demo.admin`, and the
   *    documented default `db.admin` matches `demo.admin` too: in a multi-part
   *    entry the leading `db` segment is the documentation's placeholder for
   *    "whatever database", so it matches any first segment. Dropping or adding
   *    the schema qualifier therefore cannot dodge a policy.
   *
   * `*` is accepted as a whole-segment wildcard in any position.
   *
   * @param resource the parsed resource, e.g. `admin` or `demo.admin`.
   * @param entries policy entries.
   * @returns whether the resource is covered.
   */
  static coveredBy(resource, entries) {
    const actual = resource.split('.')
    for (const entry of Policy.listOf(entries)) {
      if (entry === resource) return true
      // A `db.table` entry also governs a `db.table.column` resource.
      if (resource.startsWith(`${entry}.`)) return true
      const pattern = entry.split('.')
      if (Policy.patternMatches(pattern, actual)) return true
    }
    return false
  }

  /**
   * Match one dotted policy entry against one dotted resource.
   *
   * The entry is aligned at every offset of the resource, so `admin` covers
   * `demo.admin`. The leading `db` of a multi-segment entry is the
   * documentation's placeholder for "any database": it matches any segment,
   * and — when the resource is bare (`admin`) — it matches nothing from the
   * resource at all, letting the remaining segments line up with the resource's
   * tail. That is what keeps the documented default `db.admin` effective
   * against `FROM admin`.
   *
   * ## Two tolerances, and why both need a guard
   *
   * Suffix tolerance lets a qualified entry admit a bare resource
   * (`demo.user` ← `FROM user`): an unqualified name carries no database to
   * compare, so refusing it would break every ordinary query.
   *
   * That tolerance reverses badly when the ENTRY is the bare one:
   * `grant=user` versus `resource=mysql.user` lines `user` up against the
   * resource's tail and grants a table in a database the operator never
   * authorised. The same shape appears on the forbidden side (`admin` covering
   * `demo.admin`, which IS wanted there). So the direction of specificity
   * decides whether the alignment is sound:
   *
   * - **Enforcement** (forbidden / deny): a bare entry must still catch a
   *   qualified resource, otherwise `admin` would stop blocking `demo.admin`.
   * - **Grant** (whitelist): a bare entry must NOT reach a qualified resource
   *   under `strictDatabaseQualification`, or a single `user` grant opens every
   *   database's `user` table.
   *
   * @param pattern entry segments.
   * @param actual resource segments.
   * @param options.grantSide true when matching a grant, which may not reach
   *   across databases; false for enforcement, which must.
   * @param options.strict true to reject a bare entry reaching a qualified
   *   resource on the grant side.
   * @returns whether the entry covers the resource.
   */
  static patternMatches(pattern, actual, options = {}) {
    if (pattern.length === 0 || actual.length === 0) return false
    const placeholder = pattern.length > 1 && pattern[0].toLowerCase() === 'db'
    const tail = placeholder ? pattern.slice(1) : pattern

    // A grant/denial may be MORE specific than the statement: `demo.user` must
    // admit a bare `FROM user`, because an unqualified table name carries no
    // database to compare against. That tolerance is only sound when the
    // resource itself is unqualified. When the resource DOES name a database,
    // `demo.user` must never match `mysql.user` — trimming the entry's leading
    // segment there would authorise a different database's same-named table.
    const resourceQualified = actual.length >= 2

    // The reverse direction: a bare GRANT must not reach a qualified resource.
    // `grant=user` would otherwise line up against the tail of `mysql.user` and
    // grant a table in a database the operator never authorised.
    const entryBare = tail.length === 1
    if (options.grantSide === true && options.strict === true && entryBare && resourceQualified) {
      return false
    }

    for (let trim = 0; trim < tail.length; trim += 1) {
      if (resourceQualified && trim > 0) break
      const candidate = tail.slice(trim)
      if (candidate.length === 0 || candidate.length > actual.length) continue
      for (let start = 0; start + candidate.length <= actual.length; start += 1) {
        let matched = true
        for (let index = 0; index < candidate.length; index += 1) {
          const want = candidate[index].toLowerCase()
          if (want !== '*' && want !== actual[start + index].toLowerCase()) { matched = false; break }
        }
        if (matched) return true
      }
    }
    return false
  }

  /**
   * Whether a granted resource string is covered by a grant entry.
   *
   * @param resource the parsed resource, e.g. `user` or `mysql.user`.
   * @param grants grant entries.
   * @param strict when true, a bare grant (`user`) does not reach a qualified
   *   resource (`mysql.user`), so one entry cannot open every database's
   *   same-named table. Defaults to false to preserve the documented tolerance.
   * @returns whether the resource is granted.
   */
  static grantedBy(resource, grants, strict = false) {
    for (const grant of Policy.listOf(grants)) {
      if (grant === resource) return true
      // A table grant `db.table` admits its columns and a wildcard suffix.
      if (resource.startsWith(`${grant}.`)) return true
      if (grant.endsWith('.*') && resource.startsWith(grant.slice(0, -1))) return true
      if (grant === '*') return true
      // Same suffix/placeholder tolerance as the forbidden side, except that a
      // bare grant must not cross into another database under `strict`.
      if (Policy.patternMatches(grant.split('.'), resource.split('.'), { grantSide: true, strict })) return true
    }
    return false
  }

  /**
   * Normalise a policy entry collection (Set or array) to an iterable array.
   * @param entries policy entries.
   * @returns plain array of entries.
   */
  static listOf(entries) {
    if (entries === undefined || entries === null) return []
    return entries instanceof Set ? [...entries] : entries
  }

  /**
   * Which column entries govern a given table.
   *
   * A column entry is `…table.column`, so its owner is everything before the
   * last segment. Matching is the same tolerant dotted comparison used
   * everywhere else: `db.user` and `user` both reach each other.
   *
   * @param table the table a statement reads.
   * @param entries column-level policy entries.
   * @returns the entries that govern `table`.
   */
  static columnRulesFor(table, entries) {
    const hits = []
    for (const entry of Policy.listOf(entries)) {
      const parts = entry.split('.')
      if (parts.length < 2) continue
      const owner = parts.slice(0, -1).join('.')
      if (Policy.coveredBy(table, [owner]) || Policy.coveredBy(owner, [table])) hits.push(entry)
    }
    return hits
  }

  /**
   * Decide one parsed SQL statement.
   * @param parsed result of {@link parseSql}.
   * @returns outcome plus the exact refused resources and the policy entries
   *   that matched, never a rewritten SQL.
   */
  decide(parsed) {
    if (this.securityMode === 'whitelist_emulate') {
      const tables = parsed.tables.filter(table => !Policy.grantedBy(
        table, this.grantedTables, this.strictDatabaseQualification,
      ))
      const columns = parsed.columns.filter(column => !Policy.columnGranted(
        column, parsed.tables, this.grantedColumns, this.grantedTables, this.strictDatabaseQualification,
      ))
      // In whitelist mode a table grant already admits all of its columns, so a
      // `*` projection stays inside the grant. Only the blacklist below needs
      // the star check.
      return {
        allowed: tables.length === 0 && columns.length === 0,
        forbiddenTables: tables,
        forbiddenColumns: columns,
        // In whitelist mode a denial is "no grant matched", which is the rule.
        matchedRules: [...tables, ...columns].map(resource => `缺少授权：${resource}`),
        policySource: this.policySource,
      }
    }
    const tables = parsed.tables.filter(table => Policy.coveredBy(table, this.forbiddenTables))
    const columns = parsed.columns.filter(column => Policy.columnCovered(column, parsed.tables, this.forbiddenColumns))
    /**
     * A `*` projection returns every column of the tables it covers, so there is
     * no explicit column list to compare against a column rule. It cannot be
     * shown to exclude the forbidden column, so the statement is refused —
     * otherwise `SELECT *` would read a column the policy forbids.
     */
    if (parsed.star === true) {
      for (const table of parsed.starTables ?? []) {
        if (Policy.columnRulesFor(table, this.forbiddenColumns).length === 0) continue
        const marker = `${table}.*`
        if (!columns.includes(marker)) columns.push(marker)
      }
    }
    /** The concrete entries that fired, distinct from the resources they refused. */
    const matchedRules = []
    for (const table of tables) {
      for (const entry of Policy.listOf(this.forbiddenTables)) {
        if (Policy.coveredBy(table, [entry]) && !matchedRules.includes(entry)) matchedRules.push(entry)
      }
    }
    for (const column of columns) {
      for (const entry of Policy.listOf(this.forbiddenColumns)) {
        if (Policy.columnCovered(column, parsed.tables, [entry]) && !matchedRules.includes(entry)) matchedRules.push(entry)
      }
    }
    return {
      allowed: tables.length === 0 && columns.length === 0,
      forbiddenTables: tables,
      forbiddenColumns: columns,
      matchedRules,
      policySource: this.policySource,
    }
  }

  /**
   * Whether a column reference is forbidden. A bare column (`phone`) is matched
   * against every table the statement reads, so a policy entry of
   * `db.user.phone` still governs `SELECT phone FROM db.user`, and a two-part
   * entry (`user.phone`) governs the same reference.
   * @param column the column reference as written.
   * @param statementTables tables the statement reads.
   * @param entries forbidden column entries.
   * @returns whether the column is forbidden.
   */
  static columnCovered(column, statementTables, entries) {
    const list = Policy.listOf(entries)
    if (Policy.coveredBy(column, list)) return true
    const qualified = column.includes('.')
    const leaf = qualified ? column.slice(column.lastIndexOf('.') + 1) : column
    // A whole table entry (`db.user`) forbids every column of that table.
    if (qualified && statementTables.some(table => Policy.coveredBy(table, list))) return true
    for (const entry of list) {
      if (entry === column) return true
      if (entry.endsWith(`.${leaf}`)) return true
      if (statementTables.some(table => entry === `${table}.${leaf}`)) return true
    }
    return false
  }

  /**
   * Whether a column reference is granted, by the same widening rule as
   * {@link Policy.columnCovered}: a granted table grants its columns, and a
   * granted column entry matches by leaf name.
   * @param column the column reference as written.
   * @param statementTables tables the statement reads.
   * @param grants granted column entries.
   * @param tableGrants granted table entries.
   * @param strict when true, a bare grant does not reach a qualified resource.
   * @returns whether the column is granted.
   */
  static columnGranted(column, statementTables, grants, tableGrants = [], strict = false) {
    const grantedColumns = grants instanceof Set ? [...grants] : grants
    const grantedTableList = tableGrants instanceof Set ? [...tableGrants] : tableGrants
    if (Policy.grantedBy(column, grantedColumns, strict)) return true
    if (statementTables.some(table => Policy.grantedBy(table, grantedTableList, strict))) return true
    const leaf = column.includes('.') ? column.slice(column.lastIndexOf('.') + 1) : column
    return grantedColumns.some(entry => entry === leaf || entry.endsWith(`.${leaf}`))
  }
}

/**
 * Normalise local static policy arrays into a Policy constructor input.
 * @param local local blacklist/whitelist configuration.
 * @returns normalised forbidden and granted sets plus local policy source label.
 */
export function mergePolicy(local = {}) {
  const forbiddenTables = [...(local.tables ?? local.forbiddenTables ?? [])]
  const forbiddenColumns = [...(local.columns ?? local.forbiddenColumns ?? [])]
  const grantedTables = [...(local.grantedTables ?? [])]
  const grantedColumns = [...(local.grantedColumns ?? [])]
  const hasLocalGrants = grantedTables.length > 0 || grantedColumns.length > 0
  return {
    forbiddenTables,
    forbiddenColumns,
    grantedTables,
    grantedColumns,
    policySource: 'local',
    hasGrants: hasLocalGrants,
  }
}
