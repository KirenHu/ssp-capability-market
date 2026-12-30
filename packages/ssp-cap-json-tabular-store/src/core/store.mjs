/**
 * 自有存储：**表库目录由调用方指定**，本包不替你选地方，严格限定在租户沙箱内。
 *
 * 目录结构：
 * ```text
 * <dataDir>/
 *   catalog.json           # 表清单 + 每张表的字段类型 / 主键 / 索引元数据
 *   tables/<name>.jsonl    # 一行一条记录（JSON），最后一行没有逗号问题
 * ```
 *
 * 三条硬规矩：
 * - **原子写**：先写 `.tmp` 再 rename（同一目录内 rename 是原子的），中途崩了不会留下半张表；
 * - **不动源文件**：ingest 只读源 CSV/JSON，写只写 dataDir 里的副本；
 * - **查询只读**：query / aggregate / join / export 全程只 `readFileSync`，不写任何东西。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

/** 清单文件名。 */
export const CATALOG_FILE = 'catalog.json'

/** 表数据目录名。 */
export const ROWS_DIR = 'tables'

/** 清单格式版本。 */
export const STORE_VERSION = 1

/** 表名规则：字母开头，只允许字母数字下划线与短横（防路径穿越）。 */
const TABLE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/**
 * 校验表名（挡掉 `../`、绝对路径、中文路径分隔符等）。
 * @param {string} name 表名
 * @returns {string} 合法表名
 */
export function validateTableName(name) {
  const text = String(name ?? '').trim()
  if (!TABLE_NAME_RE.test(text)) {
    const error = new Error(`表名 ${JSON.stringify(name)} 不合法：必须以字母开头，只含字母数字下划线与短横，最长 64 字符`)
    error.code = 'invalid_table_name'
    throw error
  }
  return text
}

/**
 * 规整表库根目录（必须由调用方给）。
 * @param {string} dir 目录
 * @returns {string} 目录
 */
export function resolveDataDir(dir) {
  const text = String(dir ?? '').trim()
  if (text === '') {
    const error = new Error('缺少 dataDir：表库目录必须由调用方指定（本包不会替你选地方，严格限定在租户沙箱内）')
    error.code = 'missing_data_dir'
    error.hint = '例如 ingest 时传 dataDir: "/tmp/my-tables"，之后的 query/aggregate/join 传同一个目录'
    throw error
  }
  return text
}

/**
 * 表数据文件路径。
 * @param {string} dir 数据目录
 * @param {string} name 表名
 * @returns {string} 路径
 */
export function rowsPath(dir, name) {
  return join(dir, ROWS_DIR, `${validateTableName(name)}.jsonl`)
}

/**
 * 原子写文件（先写 tmp，再 rename）。
 * @param {string} path 目标路径
 * @param {string} content 内容
 * @returns {number} 字节数
 */
export function atomicWrite(path, content) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const fd = openSync(tmp, 'w')
  let bytes = 0
  try {
    const buffer = Buffer.from(content, 'utf8')
    writeSync(fd, buffer)
    bytes = buffer.length
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 清理失败不影响结论
    }
    const failure = new Error(`写 ${path} 失败：${error?.message ?? error}`)
    failure.code = 'store_write_failed'
    throw failure
  }
  return bytes
}

/**
 * 读清单（不存在就返回空清单）。
 * @param {string} dir 数据目录
 * @returns {{version:number, tables:Record<string, object>}} 清单
 */
export function readCatalog(dir) {
  const path = join(dir, CATALOG_FILE)
  if (!existsSync(path)) return { version: STORE_VERSION, tables: {} }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    const failure = new Error(`表库清单损坏（${path}）：${error?.message ?? error}`)
    failure.code = 'catalog_corrupt'
    throw failure
  }
  return { version: parsed.version ?? STORE_VERSION, tables: parsed.tables ?? {} }
}

/**
 * 写清单（原子）。
 * @param {string} dir 数据目录
 * @param {object} catalog 清单
 * @returns {number} 字节数
 */
export function writeCatalog(dir, catalog) {
  mkdirSync(dir, { recursive: true })
  return atomicWrite(join(dir, CATALOG_FILE), `${JSON.stringify(catalog, null, 2)}\n`)
}

/**
 * 写一张表：先写数据文件，再更新清单（两步都原子；顺序保证清单不会指向不存在的文件）。
 * @param {string} dir 数据目录
 * @param {string} name 表名
 * @param {Array<object>} rows 行
 * @param {object} meta 元数据（fields / primaryKey / source / index）
 * @returns {{meta:object, files:object}} 写入结果
 */
export function writeTable(dir, name, rows, meta = {}) {
  const table = validateTableName(name)
  mkdirSync(join(dir, ROWS_DIR), { recursive: true })
  const content = rows.map((row) => JSON.stringify(row)).join('\n')
  const bytes = atomicWrite(rowsPath(dir, table), content === '' ? '' : `${content}\n`)
  const catalog = readCatalog(dir)
  const now = new Date().toISOString()
  const entry = {
    name: table,
    source: meta.source ?? null,
    createdAt: catalog.tables[table]?.createdAt ?? now,
    updatedAt: now,
    rowCount: rows.length,
    primaryKey: meta.primaryKey ?? null,
    fields: meta.fields ?? [],
    index: { ...(meta.index ?? {}), bytes, rows: rows.length },
    files: { rows: `${ROWS_DIR}/${table}.jsonl` },
    version: STORE_VERSION,
  }
  catalog.tables[table] = entry
  writeCatalog(dir, { version: STORE_VERSION, tables: catalog.tables })
  return { meta: entry, files: entry.files }
}

/**
 * 读一张表（只读）。
 * @param {string} dir 数据目录
 * @param {string} name 表名
 * @returns {{meta:object, rows:Array<object>, fields:string[]}} 表内容
 */
export function readTable(dir, name) {
  const table = validateTableName(name)
  const catalog = readCatalog(dir)
  const meta = catalog.tables[table]
  if (!meta) {
    const error = new Error(`表 ${JSON.stringify(table)} 不存在（数据目录 ${dir}）`)
    error.code = 'table_not_found'
    error.hint = '先 ingest 一份 CSV/JSON，或用 list 看看现有表'
    throw error
  }
  const path = join(dir, meta.files?.rows ?? `${ROWS_DIR}/${table}.jsonl`)
  if (!existsSync(path)) {
    const error = new Error(`表 ${table} 的元数据在，但数据文件不见了：${path}`)
    error.code = 'table_data_missing'
    throw error
  }
  const raw = readFileSync(path, 'utf8')
  const rows = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
  return { meta, rows, fields: (meta.fields ?? []).map((field) => field.name) }
}

/**
 * 列出所有表。
 * @param {string} dir 数据目录
 * @returns {Array<object>} 表元数据
 */
export function listTables(dir) {
  const catalog = readCatalog(dir)
  return Object.values(catalog.tables).sort((left, right) => String(left.name).localeCompare(String(right.name)))
}

/**
 * 表数据文件的大小（字节）。
 * @param {string} dir 数据目录
 * @param {string} name 表名
 * @returns {number} 字节数
 */
export function tableBytes(dir, name) {
  const path = rowsPath(dir, name)
  return existsSync(path) ? statSync(path).size : 0
}
