import { readFile, stat } from 'node:fs/promises'
import { normalizeHeader, parseCsv, pickAlias, rowsToObjects } from './csv.js'
import { parseMoney } from './money.js'
import { parseDate, formatDate } from './dates.js'
import { resolveUserPath } from './paths.js'

const ORDER_ALIASES = {
  orderId: ['订单号', '订单编号', '单号', '业务单号', 'order_id', 'orderid', 'order', '订单'],
  customer: ['客户', '客户名称', '客户名', '公司', '公司名称', 'customer', 'client', '往来单位'],
  revenue: ['收入', '金额', '订单金额', '合同金额', '销售额', '营收', 'revenue', 'amount', 'sales'],
  product: ['产品', '产品名称', '品名', '型号', 'product', 'item', 'sku'],
  quantity: ['数量', '件数', '台数', 'qty', 'quantity', 'count'],
  quotedMaterialCost: [
    '报价材料成本',
    '报价材料',
    '报价材料费',
    '材料报价',
    '材料成本报价',
    'quoted_material_cost',
  ],
  quotedLaborCost: [
    '报价人工成本',
    '报价人工',
    '报价人工费',
    '人工报价',
    '人工成本报价',
    'quoted_labor_cost',
  ],
  date: ['日期', '订单日期', '下单日期', 'date', 'order_date'],
  standardMaterialUnitCost: [
    '标准材料单位成本',
    '标准单位材料成本',
    '标准材料成本',
    'standard_material_unit_cost',
  ],
  standardHours: ['标准工时', 'standard_hours'],
}

const MATERIAL_ALIASES = {
  orderId: ['订单号', '订单编号', '单号', '业务单号', 'order_id', 'orderid', 'order'],
  amount: ['金额', '材料金额', '材料成本', '材料费', '成本', 'amount', 'material_cost', 'cost'],
  product: ['产品', '产品名称', '品名', '型号', 'product', 'item', 'sku'],
  material: ['材料', '材料名称', '物料', '物料名称', '原料', 'material', 'item'],
  qty: ['用量', '数量', '单耗', '单位用量', 'qty', 'quantity', 'usage'],
  unitCost: ['单价', '材料单价', '实际单价', 'unit_cost', 'unit_price', 'unitprice'],
  standardUnitCost: [
    '标准单价',
    '标准单位成本',
    '标准单位材料成本',
    '标准成本',
    'standard_unit_cost',
    'standardunitcost',
  ],
  note: ['备注', '说明', 'note', 'remark'],
}

const LABOR_ALIASES = {
  orderId: ['订单号', '订单编号', '单号', '业务单号', 'order_id', 'orderid', 'order'],
  hours: ['工时', '小时', '耗时', '用工时长', 'hours', 'hour', 'labor_hours'],
  rate: ['费率', '小时费率', '时薪', '工资率', 'rate', 'hourly_rate'],
  worker: ['工人', '人员', '姓名', '师傅', 'worker', 'employee', 'name'],
  note: ['备注', '说明', 'note', 'remark'],
}

function parseNumber(value, fallback = Number.NaN) {
  const raw = String(value ?? '').trim().replace(/[,，\s]/g, '')
  if (!raw) return fallback
  const number = Number(raw)
  return Number.isFinite(number) ? number : fallback
}

function optionalMoney(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const number = parseMoney(raw)
  return Number.isFinite(number) ? number : null
}

function optionalDate(value) {
  const date = parseDate(value)
  return date ? formatDate(date) : ''
}

/** Header detection that also works when the file has a header but no data rows. */
function looksLikeHeader(rows, aliases) {
  if (rows.length === 0) return false
  const cells = new Set(rows[0].map(normalizeHeader))
  return Object.values(aliases).some((group) =>
    group.some((alias) => cells.has(normalizeHeader(alias))),
  )
}

function assertRequiredColumns(rows, objects, aliases, required, label) {
  if (!looksLikeHeader(rows, aliases)) return false
  if (rows.length < 2) {
    throw new Error(`${label} CSV 只有表头，没有数据行。请至少填一行。`)
  }
  const labels = { orderId: '订单号', customer: '客户', revenue: '收入', hours: '工时' }
  const missing = required
    .filter((field) => !pickAlias(objects[0], aliases[field]))
    .map((field) => labels[field] ?? field)
  if (missing.length) {
    throw new Error(`${label} CSV 缺少必要列：${missing.join('、')}。当前表头：${rows[0].join('、')}。`)
  }
  return true
}

function orderFromObject(object) {
  return {
    orderId: pickAlias(object, ORDER_ALIASES.orderId),
    customer: pickAlias(object, ORDER_ALIASES.customer),
    revenue: parseMoney(pickAlias(object, ORDER_ALIASES.revenue)),
    product: pickAlias(object, ORDER_ALIASES.product),
    quantity: parseNumber(pickAlias(object, ORDER_ALIASES.quantity), 1),
    quotedMaterialCost: optionalMoney(pickAlias(object, ORDER_ALIASES.quotedMaterialCost)),
    quotedLaborCost: optionalMoney(pickAlias(object, ORDER_ALIASES.quotedLaborCost)),
    date: optionalDate(pickAlias(object, ORDER_ALIASES.date)),
  }
}

function orderFromCells(cells) {
  return {
    orderId: String(cells[0] ?? '').trim(),
    customer: String(cells[1] ?? '').trim(),
    revenue: parseMoney(cells[2]),
    product: String(cells[3] ?? '').trim(),
    quantity: parseNumber(cells[4], 1),
    quotedMaterialCost: optionalMoney(cells[5]),
    quotedLaborCost: optionalMoney(cells[6]),
    date: optionalDate(cells[7]),
  }
}

/**
 * Parse an order CSV and, when the sheet also carries standard cost columns,
 * a product-standard list derived from it.
 */
export function parseOrderRows(text) {
  const rows = parseCsv(text)
  if (rows.length === 0) return { orders: [], products: [] }
  const objects = rowsToObjects(rows)
  const header = assertRequiredColumns(
    rows,
    objects,
    ORDER_ALIASES,
    ['orderId', 'customer', 'revenue'],
    '订单',
  )
  const orders = header ? objects.map((object) => orderFromObject(object)) : rows.map(orderFromCells)
  const products = new Map()
  if (header) {
    for (const object of objects) {
      const product = pickAlias(object, ORDER_ALIASES.product)
      if (!product) continue
      const standardMaterialUnitCost = optionalMoney(
        pickAlias(object, ORDER_ALIASES.standardMaterialUnitCost),
      )
      const standardHours = parseNumber(pickAlias(object, ORDER_ALIASES.standardHours), Number.NaN)
      if (standardMaterialUnitCost == null && !Number.isFinite(standardHours)) continue
      const key = product.toLowerCase()
      const existing = products.get(key) ?? {
        product,
        standardMaterialUnitCost: null,
        standardHours: null,
      }
      if (standardMaterialUnitCost != null) existing.standardMaterialUnitCost = standardMaterialUnitCost
      if (Number.isFinite(standardHours)) existing.standardHours = standardHours
      products.set(key, existing)
    }
  }
  return { orders, products: [...products.values()] }
}

function materialFromObject(object) {
  const orderId = pickAlias(object, MATERIAL_ALIASES.orderId)
  const amountRaw = pickAlias(object, MATERIAL_ALIASES.amount)
  const product = pickAlias(object, MATERIAL_ALIASES.product)
  const material = pickAlias(object, MATERIAL_ALIASES.material)
  const qty = parseNumber(pickAlias(object, MATERIAL_ALIASES.qty), 1)
  const unitCost = optionalMoney(pickAlias(object, MATERIAL_ALIASES.unitCost))
  const standardUnitCost = optionalMoney(pickAlias(object, MATERIAL_ALIASES.standardUnitCost))
  const note = pickAlias(object, MATERIAL_ALIASES.note)

  // A row with both an order number and an amount is a direct order cost.
  if (orderId && amountRaw !== '') {
    return {
      kind: 'direct',
      orderId,
      amount: parseMoney(amountRaw),
      material: material || '材料',
      note,
    }
  }
  if (product) {
    return {
      kind: 'bom',
      product,
      material: material || '材料',
      qty,
      unitCost,
      standardUnitCost,
      note,
    }
  }
  if (orderId) {
    return { kind: 'direct', orderId, amount: Number.NaN, material: material || '材料', note }
  }
  return { kind: 'bom', product: '', material: material || '', qty, unitCost, standardUnitCost, note }
}

function materialFromCells(cells) {
  const orderId = String(cells[0] ?? '').trim()
  const amountRaw = String(cells[1] ?? '').trim()
  const product = String(cells[2] ?? '').trim()
  const material = String(cells[3] ?? '').trim()
  if (orderId && amountRaw !== '') {
    return {
      kind: 'direct',
      orderId,
      amount: parseMoney(amountRaw),
      material: material || '材料',
      note: '',
    }
  }
  return {
    kind: 'bom',
    product,
    material: material || '材料',
    qty: parseNumber(cells[4], 1),
    unitCost: optionalMoney(cells[5]),
    standardUnitCost: optionalMoney(cells[6]),
    note: '',
  }
}

/** Materials CSV: direct amounts and/or BOM lines, classified per row. */
export function parseMaterialRows(text) {
  const rows = parseCsv(text)
  if (rows.length === 0) return []
  const objects = rowsToObjects(rows)
  const header = assertRequiredColumns(rows, objects, MATERIAL_ALIASES, [], '材料')
  return header ? objects.map((object) => materialFromObject(object)) : rows.map(materialFromCells)
}

function laborFromObject(object) {
  return {
    orderId: pickAlias(object, LABOR_ALIASES.orderId),
    hours: parseNumber(pickAlias(object, LABOR_ALIASES.hours), Number.NaN),
    rate: optionalMoney(pickAlias(object, LABOR_ALIASES.rate)),
    worker: pickAlias(object, LABOR_ALIASES.worker),
    note: pickAlias(object, LABOR_ALIASES.note),
  }
}

function laborFromCells(cells) {
  return {
    orderId: String(cells[0] ?? '').trim(),
    hours: parseNumber(cells[1], Number.NaN),
    rate: optionalMoney(cells[2]),
    worker: String(cells[3] ?? '').trim(),
    note: '',
  }
}

export function parseLaborRows(text) {
  const rows = parseCsv(text)
  if (rows.length === 0) return []
  const objects = rowsToObjects(rows)
  const header = assertRequiredColumns(rows, objects, LABOR_ALIASES, ['orderId', 'hours'], '人工')
  return header ? objects.map((object) => laborFromObject(object)) : rows.map(laborFromCells)
}

/** Decode a CSV buffer: UTF-8 first, then GBK (Excel on Chinese Windows). */
function decodeText(buffer) {
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buffer)
  } catch {
    return utf8
  }
}

/** Read a CSV file, resolving relative paths against the agent workspace. */
export async function readCsvText(source, baseDir = process.cwd()) {
  let text = String(source ?? '').trim()
  if (!text) throw new Error('没有提供 CSV 路径。')
  // Strip quotes from Windows "copy as path" values.
  if (/^["'].*["']$/.test(text)) text = text.slice(1, -1).trim()
  const candidate = resolveUserPath(text, baseDir)
  try {
    const info = await stat(candidate)
    if (info.isDirectory()) throw new Error(`这是一个文件夹，不是 CSV 文件：${candidate}`)
    if (info.isFile()) {
      return { text: decodeText(await readFile(candidate)), file: candidate }
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`找不到 CSV 文件：${text}。请传绝对路径，带空格的路径请用引号包住。`)
    }
    throw error
  }
  throw new Error(`找不到 CSV 文件：${text}。请传绝对路径，带空格的路径请用引号包住。`)
}

export function importHelp() {
  return [
    '毛利数据导入格式：',
    '  /margin-import D:\\账目\\订单.csv',
    '  /margin-import D:\\账目\\订单.csv D:\\账目\\材料.csv D:\\账目\\人工.csv',
    '',
    '订单 CSV：订单号、客户、收入、产品、数量、报价材料成本、报价人工成本、日期',
    '材料 CSV：订单号 + 金额（直接成本），或 产品 + 材料 + 用量 + 单价（BOM）',
    '人工 CSV：订单号、工时、费率、工人',
    '',
    '表头支持中英文别名（order_id / customer / revenue / product / qty / unit_cost 等）。',
    '可选：订单 CSV 里带「标准材料单位成本」「标准工时」列会写入产品标准成本。',
  ].join('\n')
}
