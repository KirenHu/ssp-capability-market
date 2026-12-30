import path from 'node:path'
import { readJson, writeJsonAtomic } from './jsonStore.js'
import { matchOrderId, normalizeOrderId } from './match.js'
import { formatDate, parseDate } from './dates.js'

function emptyData() {
  return { version: 1, orders: [], materials: [], labor: [], products: [], corrections: [] }
}

const EMPTY = emptyData()

function nullableNumber(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function normalizeDate(value) {
  const date = parseDate(value)
  return date ? formatDate(date) : ''
}

/**
 * Stable identity of a material/labor line. The amount/hours are deliberately
 * NOT part of the key: re-importing a corrected CSV must update the line, not
 * append a second one and double the cost.
 */
function materialLogicalKey(row) {
  const note = normalizeOrderId(row?.note)
  if (row?.kind === 'bom') {
    return `bom|${normalizeOrderId(row.product)}|${normalizeOrderId(row.material)}|${note}`
  }
  return `direct|${normalizeOrderId(row.orderId)}|${normalizeOrderId(row.material || '材料')}|${note}`
}

function laborLogicalKey(row) {
  return `labor|${normalizeOrderId(row?.orderId)}|${normalizeOrderId(row?.worker)}|${normalizeOrderId(row?.note)}`
}

/**
 * One JSON file holds every imported table. Arrays are always copied on load
 * and on read, so two store instances never mutate the same empty constant.
 */
export class MarginStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.file = path.join(dataDir, 'margin.json')
    this.data = emptyData()
  }

  async load() {
    const loaded = await readJson(this.file, EMPTY)
    this.data = {
      version: 1,
      orders: Array.isArray(loaded?.orders) ? loaded.orders.slice() : [],
      materials: Array.isArray(loaded?.materials) ? loaded.materials.slice() : [],
      labor: Array.isArray(loaded?.labor) ? loaded.labor.slice() : [],
      products: Array.isArray(loaded?.products) ? loaded.products.slice() : [],
      corrections: Array.isArray(loaded?.corrections) ? loaded.corrections.slice() : [],
    }
    return this
  }

  async save() {
    await writeJsonAtomic(this.file, this.data)
  }

  allOrders() {
    return this.data.orders.slice()
  }

  allMaterials() {
    return this.data.materials.slice()
  }

  allLabor() {
    return this.data.labor.slice()
  }

  allProducts() {
    return this.data.products.slice()
  }

  allCorrections() {
    return this.data.corrections.slice()
  }

  /** Insert or update orders keyed by the normalized order number. */
  async upsertOrders(rows) {
    let added = 0
    let updated = 0
    const skipped = []
    const byId = new Map(this.data.orders.map((order) => [normalizeOrderId(order.orderId), order]))
    const batchSeen = new Set()
    for (const row of rows ?? []) {
      const orderId = String(row?.orderId ?? '').trim()
      const customer = String(row?.customer ?? '').trim()
      const revenue = Number(row?.revenue)
      if (!orderId) {
        skipped.push({ row, reason: '订单号为空' })
        continue
      }
      if (!customer) {
        skipped.push({ row, reason: '客户为空' })
        continue
      }
      if (!Number.isFinite(revenue) || revenue < 0) {
        skipped.push({ row, reason: '收入无法识别' })
        continue
      }
      const quantity = Number(row?.quantity)
      const key = normalizeOrderId(orderId)
      if (batchSeen.has(key)) {
        skipped.push({ row, reason: `订单号重复：${orderId}` })
        continue
      }
      batchSeen.add(key)
      const existing = byId.get(key)
      const next = {
        orderId,
        customer,
        revenue,
        product: String(row?.product ?? '').trim(),
        quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
        quotedMaterialCost: nullableNumber(row?.quotedMaterialCost),
        quotedLaborCost: nullableNumber(row?.quotedLaborCost),
        date: normalizeDate(row?.date),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      if (existing) {
        Object.assign(existing, next)
        updated += 1
      } else {
        this.data.orders.push(next)
        byId.set(key, next)
        added += 1
      }
    }
    await this.save()
    return { added, updated, skipped }
  }

  /** Product standards: per-unit material cost and standard hours. */
  async upsertProducts(rows) {
    let added = 0
    let updated = 0
    const skipped = []
    for (const row of rows ?? []) {
      const product = String(row?.product ?? '').trim()
      if (!product) {
        skipped.push({ row, reason: '产品为空' })
        continue
      }
      const standardMaterialUnitCost = nullableNumber(row?.standardMaterialUnitCost)
      const standardHours = nullableNumber(row?.standardHours)
      if (standardMaterialUnitCost == null && standardHours == null) {
        skipped.push({ row, reason: '缺少标准材料成本/标准工时' })
        continue
      }
      const key = normalizeOrderId(product)
      const existing = this.data.products.find((item) => normalizeOrderId(item.product) === key)
      const next = {
        product,
        standardMaterialUnitCost,
        standardHours,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      if (existing) {
        Object.assign(existing, next)
        updated += 1
      } else {
        this.data.products.push(next)
        added += 1
      }
    }
    await this.save()
    return { added, updated, skipped }
  }

  /**
   * Materials come in two shapes: a direct amount tied to an order, or a BOM
   * line tied to a product (qty is per unit, multiplied by the order quantity).
   * Rows are upserted by key so re-importing the same CSV does not double count.
   */
  async addMaterials(rows) {
    let added = 0
    let updated = 0
    const skipped = []
    const byKey = new Map(this.data.materials.map((item) => [item.key, item]))
    const byLogical = new Map(this.data.materials.map((item) => [materialLogicalKey(item), item]))
    for (const row of rows ?? []) {
      const kind = row?.kind === 'bom' ? 'bom' : 'direct'
      let next
      if (kind === 'direct') {
        const orderId = String(row?.orderId ?? '').trim()
        const amount = Number(row?.amount)
        if (!orderId) {
          skipped.push({ row, reason: '材料行缺少订单号' })
          continue
        }
        if (!Number.isFinite(amount)) {
          skipped.push({ row, reason: '材料金额无法识别' })
          continue
        }
        const material = String(row?.material ?? '').trim() || '材料'
        next = {
          kind: 'direct',
          orderId,
          amount,
          material,
          note: String(row?.note ?? '').trim(),
          source: String(row?.source ?? 'csv'),
          key:
            String(row?.key ?? '').trim() ||
            materialLogicalKey({ kind: 'direct', orderId, material, note: row?.note }),
        }
      } else {
        const product = String(row?.product ?? '').trim()
        const material = String(row?.material ?? '').trim()
        if (!product) {
          skipped.push({ row, reason: 'BOM 行缺少产品' })
          continue
        }
        if (!material) {
          skipped.push({ row, reason: 'BOM 行缺少材料名称' })
          continue
        }
        const qty = Number(row?.qty)
        const unitCost = nullableNumber(row?.unitCost)
        const standardUnitCost = nullableNumber(row?.standardUnitCost)
        next = {
          kind: 'bom',
          product,
          material,
          qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
          unitCost,
          standardUnitCost,
          note: String(row?.note ?? '').trim(),
          source: String(row?.source ?? 'csv'),
          key:
            String(row?.key ?? '').trim() ||
            materialLogicalKey({ kind: 'bom', product, material, note: row?.note }),
        }
      }
      const logical = materialLogicalKey(next)
      const existing = byKey.get(next.key) ?? byLogical.get(logical)
      if (existing) {
        Object.assign(existing, next)
        byKey.set(next.key, existing)
        byLogical.set(logical, existing)
        updated += 1
      } else {
        this.data.materials.push(next)
        byKey.set(next.key, next)
        byLogical.set(logical, next)
        added += 1
      }
    }
    await this.save()
    return { added, updated, skipped }
  }

  async addLabor(rows) {
    let added = 0
    let updated = 0
    const skipped = []
    const byKey = new Map(this.data.labor.map((item) => [item.key, item]))
    const byLogical = new Map(this.data.labor.map((item) => [laborLogicalKey(item), item]))
    for (const row of rows ?? []) {
      const orderId = String(row?.orderId ?? '').trim()
      const hours = Number(row?.hours)
      if (!orderId) {
        skipped.push({ row, reason: '人工行缺少订单号' })
        continue
      }
      if (!Number.isFinite(hours) || hours < 0) {
        skipped.push({ row, reason: '工时无法识别' })
        continue
      }
      const worker = String(row?.worker ?? '').trim()
      const rate = nullableNumber(row?.rate)
      const next = {
        orderId,
        hours,
        rate,
        worker,
        note: String(row?.note ?? '').trim(),
        source: String(row?.source ?? 'csv'),
        key:
          String(row?.key ?? '').trim() ||
          laborLogicalKey({ orderId, worker, note: row?.note }),
      }
      const logical = laborLogicalKey(next)
      const existing = byKey.get(next.key) ?? byLogical.get(logical)
      if (existing) {
        Object.assign(existing, next)
        byKey.set(next.key, existing)
        byLogical.set(logical, existing)
        updated += 1
      } else {
        this.data.labor.push(next)
        byKey.set(next.key, next)
        byLogical.set(logical, next)
        added += 1
      }
    }
    await this.save()
    return { added, updated, skipped }
  }

  /** Record a manual wrong-order-id -> right-order-id correction. */
  async setCorrection(wrong, right) {
    const from = String(wrong ?? '').trim()
    const to = String(right ?? '').trim()
    if (!from || !to) throw new Error('修正需要同时提供错误单号和正确单号。')
    const key = normalizeOrderId(from)
    const existing = this.data.corrections.find((item) => normalizeOrderId(item.from) === key)
    if (existing) {
      existing.to = to
      existing.updatedAt = new Date().toISOString()
    } else {
      this.data.corrections.push({
        from,
        to,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    }
    await this.save()
    return { from, to }
  }

  findOrder(key) {
    const candidates = this.data.orders.map((order) => order.orderId)
    const hit = matchOrderId(key, candidates, this.data.corrections)
    if (!hit) return null
    const wanted = normalizeOrderId(hit.orderId)
    return this.data.orders.find((order) => normalizeOrderId(order.orderId) === wanted) ?? null
  }

  /**
   * Manual cost override used by `/margin-cost`.
   * material: value is an amount. labor: value is hours, rate optional.
   */
  async setCost(orderKey, type, value, rate = null) {
    const order = this.findOrder(orderKey)
    if (!order) throw new Error(`没有找到订单：${orderKey}`)
    const amount = Number(value)
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error('成本金额/工时必须是大于等于 0 的数字。')
    }
    if (type === 'material') {
      await this.addMaterials([
        {
          kind: 'direct',
          orderId: order.orderId,
          amount,
          material: '手工成本',
          note: '手工录入',
          source: 'manual',
          key: `manual|direct|${normalizeOrderId(order.orderId)}`,
        },
      ])
      return { order, type, value: amount, rate: null }
    }
    if (type === 'labor') {
      const rateValue = nullableNumber(rate)
      if (rate != null && (rateValue == null || rateValue <= 0)) {
        throw new Error('费率必须是大于 0 的数字。')
      }
      await this.addLabor([
        {
          orderId: order.orderId,
          hours: amount,
          rate: rateValue,
          worker: '手工录入',
          source: 'manual',
          key: `manual|labor|${normalizeOrderId(order.orderId)}`,
        },
      ])
      return { order, type, value: amount, rate: rateValue }
    }
    throw new Error(`未知成本类型：${type}（只支持 material / labor）`)
  }

  stats() {
    return {
      orders: this.data.orders.length,
      materials: this.data.materials.length,
      labor: this.data.labor.length,
      products: this.data.products.length,
      corrections: this.data.corrections.length,
    }
  }
}
