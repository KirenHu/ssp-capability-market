import {
  BASELINE_LABELS,
  LABOR_SOURCE_LABELS,
  MATERIAL_SOURCE_LABELS,
  breakDownLoss,
  buildCostingContext,
  computeOrderMargin,
  normalizeTargetMargin,
} from './cost.js'
import { formatMoney } from './money.js'

function percent(rate) {
  return rate == null ? '—' : `${(rate * 100).toFixed(1)}%`
}

function signedMoney(value) {
  if (!Number.isFinite(value) || value === 0) return '0元'
  return value > 0 ? `+${formatMoney(value)}` : `-${formatMoney(-value)}`
}

function varianceLabel(variance, baseline) {
  if (!Number.isFinite(variance) || variance === 0) return '0元'
  const amount = signedMoney(variance)
  if (!Number.isFinite(baseline) || baseline <= 0) return `${amount}（无基线）`
  const rate = Math.abs((variance / baseline) * 100).toFixed(0)
  return `${amount}（${variance > 0 ? '超' : '省'} ${rate}%）`
}

function orderLine(margin) {
  return [
    margin.order.orderId,
    margin.order.customer,
    `收入 ${formatMoney(margin.revenue)}`,
    `成本 ${formatMoney(margin.totalCost)}`,
    `利润 ${formatMoney(margin.profit)}`,
    `毛利率 ${percent(margin.marginRate)}`,
  ].join(' · ')
}

function materialRowLabel(row) {
  if (row.kind === 'bom') {
    const unit = row.unitCost ?? row.standardUnitCost
    return `${row.product || '（缺产品）'} / ${row.material || '（缺材料）'} 用量 ${row.qty ?? 1} × 单价 ${
      unit == null ? '未填' : formatMoney(unit)
    }`
  }
  const amount = Number(row.amount)
  return `订单 ${row.orderId || '（空）'} · 金额 ${Number.isFinite(amount) ? formatMoney(amount) : '无法识别'}`
}

function laborRowLabel(row) {
  const rate = row.rate == null ? '默认费率' : `${formatMoney(row.rate)}/时`
  const hours = Number(row.hours)
  return `订单 ${row.orderId || '（空）'} · ${row.worker || '未填工人'} · ${
    Number.isFinite(hours) ? `${hours} 工时` : '工时无法识别'
  } · ${rate}`
}

function aggregateCustomers(margins, targetMargin) {
  const byCustomer = new Map()
  for (const margin of margins) {
    const customer = margin.order.customer || '未填写客户'
    const acc = byCustomer.get(customer) ?? {
      customer,
      revenue: 0,
      cost: 0,
      profit: 0,
      orders: 0,
    }
    acc.revenue += margin.revenue
    acc.cost += margin.totalCost
    acc.profit += margin.profit
    acc.orders += 1
    byCustomer.set(customer, acc)
  }
  return [...byCustomer.values()]
    .map((item) => {
      const marginRate = item.revenue > 0 ? item.profit / item.revenue : null
      return {
        ...item,
        marginRate,
        shouldRaisePrice:
          item.profit < 0 || (marginRate != null && marginRate < targetMargin),
      }
    })
    .sort((a, b) => b.profit - a.profit)
}

/**
 * Customer ranking + order red/black boards + per-loss attribution.
 * Everything is derived from the raw tables; nothing is written back.
 */
export function buildMarginReport(store, options = {}) {
  const targetMargin = normalizeTargetMargin(options.targetMargin)
  const context = buildCostingContext(store, {
    defaultLaborRate: options.defaultLaborRate,
    targetMargin,
  })
  const filter = String(options.customer ?? '').trim()
  const allMargins = context.orders.map((order) => computeOrderMargin(order, context))
  let margins = allMargins
  if (filter) {
    const needle = filter.toLowerCase()
    margins = allMargins.filter(
      (margin) =>
        String(margin.order.customer).toLowerCase().includes(needle) ||
        String(margin.order.orderId).toLowerCase().includes(needle),
    )
  }

  if (context.orders.length === 0) {
    return {
      text: [
        '还没有订单数据。先用 /margin-import 导入订单 CSV。',
        '',
        '参考建议，不构成专业意见，最终决策由企业主/财务/法务确认。',
      ].join('\n'),
      customers: [],
      orders: [],
      lossOrders: [],
      profitableOrders: [],
      unmatched: { materials: context.unmatchedMaterials, labor: context.unmatchedLabor },
      targetMargin,
      context,
    }
  }

  if (margins.length === 0) {
    return {
      text: [
        `没有匹配「${filter}」的订单。`,
        '',
        '参考建议，不构成专业意见，最终决策由企业主/财务/法务确认。',
      ].join('\n'),
      customers: [],
      orders: [],
      lossOrders: [],
      profitableOrders: [],
      unmatched: { materials: context.unmatchedMaterials, labor: context.unmatchedLabor },
      targetMargin,
      context,
    }
  }

  const customers = aggregateCustomers(margins, targetMargin)
  const profitable = margins
    .filter((margin) => margin.profit > 0)
    .sort((a, b) => b.profit - a.profit)
  const black = profitable.slice(0, 5)
  const red = margins.filter((margin) => margin.profit < 0).sort((a, b) => a.profit - b.profit)

  const lines = []
  lines.push(`客户毛利报告 · ${margins.length} 个订单 / ${customers.length} 个客户`)
  if (filter) lines.push(`筛选：${filter}`)
  lines.push(`目标毛利率 ${percent(targetMargin)}：低于目标的客户建议重新谈价。`)
  const lossCustomers = customers.filter((customer) => customer.profit < 0)
  const raiseCustomers = customers.filter((customer) => customer.shouldRaisePrice)
  if (lossCustomers.length || raiseCustomers.length) {
    lines.push(
      `其中亏损客户 ${lossCustomers.length} 个，建议涨价 ${raiseCustomers.length} 个，共 ${red.length} 个亏损订单。`,
    )
  }

  lines.push('')
  lines.push('一、客户毛利排行榜（按总利润降序）')
  customers.forEach((customer, index) => {
    const tag =
      customer.profit < 0
        ? '亏损，建议暂停接单并涨价'
        : customer.shouldRaisePrice
          ? '建议涨价'
          : '维持'
    lines.push(
      `${index + 1}. ${customer.customer} · 收入 ${formatMoney(customer.revenue)} · 成本 ${formatMoney(
        customer.cost,
      )} · 毛利 ${formatMoney(customer.profit)} · 毛利率 ${percent(customer.marginRate)} · ${
        customer.orders
      } 单 · ${tag}`,
    )
  })

  lines.push('')
  lines.push('二、订单红黑榜')
  lines.push('黑榜（利润前 5）')
  if (black.length === 0) {
    lines.push('  暂无盈利订单。')
  } else {
    black.forEach((margin, index) => {
      lines.push(`  ${index + 1}. ${orderLine(margin)}`)
    })
  }
  lines.push('红榜（全部亏损订单）')
  if (red.length === 0) {
    lines.push('  没有亏损订单。')
  } else {
    red.forEach((margin, index) => {
      lines.push(`  ${index + 1}. ${orderLine(margin)}`)
    })
  }

  const noCost = margins.filter((margin) => !margin.hasMaterialData && !margin.hasLaborData)
  if (noCost.length) {
    lines.push('')
    lines.push(
      `提示：${noCost.length} 个订单没有任何材料/人工数据，毛利按 0 成本计算，结论仅供参考：${noCost
        .slice(0, 5)
        .map((margin) => margin.order.orderId)
        .join('、')}${noCost.length > 5 ? ' 等' : ''}。`,
    )
  }

  lines.push('')
  lines.push('三、亏损订单拆解')
  if (red.length === 0) {
    lines.push('没有亏损订单，不需要拆解。')
  } else {
    for (const margin of red) {
      const detail = breakDownLoss(margin)
      const baselineLabel = BASELINE_LABELS[margin.baseline.source] ?? margin.baseline.source
      lines.push(
        `- ${margin.order.orderId} · ${margin.order.customer} · 亏损 ${formatMoney(
          -margin.profit,
        )}（毛利率 ${percent(margin.marginRate)}）`,
      )
      lines.push(
        `  基线（${baselineLabel}）：材料 ${formatMoney(
          margin.baseline.material,
        )} / 人工 ${formatMoney(margin.baseline.labor)}`,
      )
      lines.push(
        `  实际：材料 ${formatMoney(margin.materialCost)}（${
          MATERIAL_SOURCE_LABELS[margin.materialSource] ?? margin.materialSource
        }） / 人工 ${formatMoney(margin.laborCost)}（${
          LABOR_SOURCE_LABELS[margin.laborSource] ?? margin.laborSource
        }）`,
      )
      lines.push(
        `  差异：材料 ${varianceLabel(detail.materialVariance, margin.baseline.material)}；人工 ${varianceLabel(
          detail.laborVariance,
          margin.baseline.labor,
        )}`,
      )
      lines.push(`  主因：${detail.cause}`)
    }
  }

  lines.push('')
  lines.push('四、未匹配数据')
  const pendingMaterials = context.unmatchedMaterials
  const pendingLabor = context.unmatchedLabor
  if (pendingMaterials.length === 0 && pendingLabor.length === 0) {
    lines.push('没有未匹配的材料/人工行。')
  } else {
    if (pendingMaterials.length) {
      lines.push(`材料 ${pendingMaterials.length} 行：`)
      for (const item of pendingMaterials.slice(0, 20)) {
        lines.push(`  - ${materialRowLabel(item.row)}：${item.reason}`)
      }
      if (pendingMaterials.length > 20) lines.push(`  - 其余 ${pendingMaterials.length - 20} 行略。`)
    }
    if (pendingLabor.length) {
      lines.push(`人工 ${pendingLabor.length} 行：`)
      for (const item of pendingLabor.slice(0, 20)) {
        lines.push(`  - ${laborRowLabel(item.row)}：${item.reason}`)
      }
      if (pendingLabor.length > 20) lines.push(`  - 其余 ${pendingLabor.length - 20} 行略。`)
    }
    lines.push('可用 /margin-fix <错误单号> = <正确单号> 修正，或检查产品/材料名称是否和订单一致。')
  }

  lines.push('')
  lines.push(
    '说明：本插件不做会计级精确核算，成本按订单直接金额、BOM 或产品标准成本估算；结果用于判断哪个客户该涨价、哪个订单不该再接。',
  )
  lines.push('参考建议，不构成专业意见，最终决策由企业主/财务/法务确认。')

  return {
    text: lines.join('\n'),
    customers,
    orders: margins,
    lossOrders: red,
    profitableOrders: black,
    unmatched: { materials: pendingMaterials, labor: pendingLabor },
    targetMargin,
    context,
  }
}
