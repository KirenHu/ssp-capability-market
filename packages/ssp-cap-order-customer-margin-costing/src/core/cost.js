import { matchOrderId, normalizeOrderId } from './match.js'

export const MATERIAL_SOURCE_LABELS = {
  direct: '订单直接金额',
  bom: 'BOM 用量×单价',
  standard: '产品标准单位成本',
  none: '无材料数据',
}

export const LABOR_SOURCE_LABELS = {
  labor: '工时×费率',
  standard: '标准工时×费率',
  none: '无人工数据',
}

export const BASELINE_LABELS = {
  quoted: '报价基线',
  mixed: '报价 + 标准成本',
  standard: '产品标准成本',
  estimated: '无报价基线，按实际构成估算',
  'quoted-estimated': '报价 + 估算（无报价基线，按实际构成估算）',
  'standard-estimated': '标准成本 + 估算（无报价基线，按实际构成估算）',
}

function numberOrNull(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function numberOr(value, fallback) {
  const number = numberOrNull(value)
  return number == null ? fallback : number
}

function positiveOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** Accepts 0.15, 15 and "15%" for the target margin; blank means 15%. */
export function normalizeTargetMargin(value) {
  if (value == null || value === '') return 0.15
  const raw = typeof value === 'string' ? value.trim().replace(/%$/, '') : value
  const number = Number(raw)
  if (!Number.isFinite(number) || number < 0) return 0.15
  return number > 1 ? number / 100 : number
}

export function orderQuantity(order) {
  const quantity = Number(order?.quantity)
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 1
}

/**
 * Resolve imported material/labor rows onto orders once, so every report and
 * tool call sees the same matching decisions.
 */
export function buildCostingContext(store, options = {}) {
  const orders = (store.allOrders?.() ?? []).slice()
  const products = (store.allProducts?.() ?? []).slice()
  const productMap = new Map(products.map((product) => [normalizeOrderId(product.product), product]))
  const orderIds = orders.map((order) => order.orderId)
  const orderProducts = new Set(
    orders.map((order) => normalizeOrderId(order.product)).filter(Boolean),
  )
  const corrections = store.allCorrections?.() ?? []
  const defaultLaborRate = positiveOr(options.defaultLaborRate, 60)
  const targetMargin = normalizeTargetMargin(options.targetMargin)

  const materials = []
  const unmatchedMaterials = []
  for (const row of store.allMaterials?.() ?? []) {
    const kind = row.kind === 'bom' ? 'bom' : 'direct'
    if (kind === 'direct') {
      const amount = Number(row.amount)
      if (!Number.isFinite(amount)) {
        unmatchedMaterials.push({ row, reason: '材料金额无法识别' })
        continue
      }
      const match = matchOrderId(row.orderId, orderIds, corrections)
      if (!match) {
        unmatchedMaterials.push({
          row,
          reason: `订单号没有对应订单：${String(row.orderId ?? '').trim() || '（空）'}`,
        })
        continue
      }
      materials.push({ row, kind, matchedOrderId: match.orderId, match })
      continue
    }
    const product = String(row.product ?? '').trim()
    if (!product) {
      unmatchedMaterials.push({ row, reason: 'BOM 行缺少产品' })
      continue
    }
    if (!orderProducts.has(normalizeOrderId(product))) {
      unmatchedMaterials.push({ row, reason: `BOM 产品没有对应订单：${product}` })
      continue
    }
    materials.push({ row, kind, matchedProduct: product, match: null })
  }

  const labor = []
  const unmatchedLabor = []
  for (const row of store.allLabor?.() ?? []) {
    const hours = Number(row.hours)
    if (!Number.isFinite(hours) || hours < 0) {
      unmatchedLabor.push({ row, reason: '工时无法识别' })
      continue
    }
    const match = matchOrderId(row.orderId, orderIds, corrections)
    if (!match) {
      unmatchedLabor.push({
        row,
        reason: `订单号没有对应订单：${String(row.orderId ?? '').trim() || '（空）'}`,
      })
      continue
    }
    labor.push({ row, matchedOrderId: match.orderId, match })
  }

  return {
    orders,
    products,
    productMap,
    materials,
    labor,
    unmatchedMaterials,
    unmatchedLabor,
    defaultLaborRate,
    targetMargin,
  }
}

/**
 * Material priority: direct order amount -> BOM (per-unit qty × unit cost ×
 * order quantity) -> product standard per-unit cost × order quantity.
 */
export function resolveMaterialCost(order, ctx) {
  const direct = ctx.materials.filter(
    (item) => item.kind === 'direct' && item.matchedOrderId === order.orderId,
  )
  if (direct.length) {
    const cost = direct.reduce((sum, item) => sum + Number(item.row.amount), 0)
    return { cost, source: 'direct', detail: `订单直接材料 ${direct.length} 行` }
  }

  const productKey = normalizeOrderId(order.product)
  const bom = productKey
    ? ctx.materials.filter(
        (item) => item.kind === 'bom' && normalizeOrderId(item.row.product) === productKey,
      )
    : []
  if (bom.length) {
    const quantity = orderQuantity(order)
    let cost = 0
    for (const item of bom) {
      const qty = numberOr(item.row.qty, 1)
      const unitCost = numberOr(item.row.unitCost, numberOr(item.row.standardUnitCost, 0))
      cost += qty * unitCost * quantity
    }
    return { cost, source: 'bom', detail: `BOM ${bom.length} 行 × 订单数量 ${quantity}` }
  }

  const product = productKey ? ctx.productMap.get(productKey) : null
  const standard = product ? numberOrNull(product.standardMaterialUnitCost) : null
  if (standard != null) {
    const quantity = orderQuantity(order)
    return {
      cost: standard * quantity,
      source: 'standard',
      detail: `标准单位成本 ${standard} × 数量 ${quantity}`,
    }
  }
  return { cost: null, source: 'none', detail: '无材料数据' }
}

/** Labor priority: matched hours × rate -> product standard hours × qty × rate. */
export function resolveLaborCost(order, ctx) {
  const rows = ctx.labor.filter((item) => item.matchedOrderId === order.orderId)
  if (rows.length) {
    let cost = 0
    for (const item of rows) {
      const hours = Number(item.row.hours)
      const rate = positiveOr(item.row.rate, ctx.defaultLaborRate)
      cost += hours * rate
    }
    return { cost, source: 'labor', detail: `${rows.length} 条工时记录` }
  }

  const productKey = normalizeOrderId(order.product)
  const product = productKey ? ctx.productMap.get(productKey) : null
  const standardHours = product ? numberOrNull(product.standardHours) : null
  if (standardHours != null) {
    const quantity = orderQuantity(order)
    const rate = ctx.defaultLaborRate
    return {
      cost: standardHours * quantity * rate,
      source: 'standard',
      detail: `标准工时 ${standardHours} × 数量 ${quantity} × ${rate} 元/时`,
    }
  }
  return { cost: null, source: 'none', detail: '无人工数据' }
}

/**
 * Quoted costs are the baseline. When they are missing we fall back to product
 * standards; when those are missing too we estimate a target-cost baseline and
 * split it by the actual material/labor mix, clearly marked as an estimate.
 */
export function buildBaseline(order, materialCost, laborCost, product, defaultLaborRate, targetMargin) {
  const quantity = orderQuantity(order)
  const revenue = Number(order.revenue) || 0
  const quotedMaterial = numberOrNull(order.quotedMaterialCost)
  const quotedLabor = numberOrNull(order.quotedLaborCost)
  const standardMaterial = product ? numberOrNull(product.standardMaterialUnitCost) : null
  const standardHours = product ? numberOrNull(product.standardHours) : null
  const productMaterial = standardMaterial != null ? standardMaterial * quantity : null
  const productLabor = standardHours != null ? standardHours * quantity * defaultLaborRate : null

  let material = quotedMaterial ?? productMaterial
  let labor = quotedLabor ?? productLabor
  let source
  if (quotedMaterial != null && quotedLabor != null) source = 'quoted'
  else if (quotedMaterial != null || quotedLabor != null) source = 'mixed'
  else source = 'standard'

  let estimated = false
  if (material == null || labor == null) {
    estimated = true
    const targetCost = Math.max(0, revenue * (1 - targetMargin))
    if (material == null && labor == null) {
      const total = materialCost + laborCost
      const share = total > 0 ? materialCost / total : 0.5
      material = targetCost * share
      labor = targetCost * (1 - share)
      source = 'estimated'
    } else if (material == null) {
      material = Math.max(0, targetCost - labor)
      source = source === 'quoted' ? 'quoted-estimated' : 'standard-estimated'
    } else {
      labor = Math.max(0, targetCost - material)
      source = source === 'quoted' ? 'quoted-estimated' : 'standard-estimated'
    }
  }

  return { material, labor, source, estimated }
}

export function computeOrderMargin(order, ctx) {
  const revenue = Number(order.revenue) || 0
  const material = resolveMaterialCost(order, ctx)
  const labor = resolveLaborCost(order, ctx)
  const materialCost = material.cost ?? 0
  const laborCost = labor.cost ?? 0
  const product = ctx.productMap.get(normalizeOrderId(order.product)) ?? null
  const baseline = buildBaseline(
    order,
    materialCost,
    laborCost,
    product,
    ctx.defaultLaborRate,
    ctx.targetMargin,
  )
  const totalCost = materialCost + laborCost
  const profit = revenue - totalCost
  return {
    order,
    product,
    revenue,
    materialCost,
    laborCost,
    totalCost,
    profit,
    marginRate: revenue > 0 ? profit / revenue : null,
    materialSource: material.source,
    materialDetail: material.detail,
    laborSource: labor.source,
    laborDetail: labor.detail,
    hasMaterialData: material.cost != null,
    hasLaborData: labor.cost != null,
    baseline,
  }
}

/** Split a loss into material overrun vs labor overrun, or blame the quote. */
export function breakDownLoss(margin) {
  const materialVariance = margin.materialCost - margin.baseline.material
  const laborVariance = margin.laborCost - margin.baseline.labor
  let cause
  if (materialVariance > 0 && materialVariance >= laborVariance) cause = '材料超支'
  else if (laborVariance > 0) cause = '工时超支'
  else cause = '报价偏低（材料与工时均未超基线）'
  return {
    materialVariance,
    laborVariance,
    cause,
    estimated: Boolean(margin.baseline.estimated),
  }
}
