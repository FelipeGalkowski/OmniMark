// Sales indicators computed from stored order snapshots.
// Shared by the API (real data) and the web app (demo data, apps/web/src/kpis.ts): keep it free of imports,
// so the same rules apply on both sides. Unknown values stay null; they are never estimated or read as zero.

export const MARKETPLACE_IDS = ['mercadolivre', 'magalu', 'amazon', 'shopee'] as const
export const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'delivered', 'cancelled', 'returned'] as const
// Logistic types in which the marketplace itself ships: nothing for the seller to dispatch.
export const MARKETPLACE_FULFILLMENT = ['fulfillment', 'fulfilled_by_shopee']
export type MarketplaceKey = typeof MARKETPLACE_IDS[number]
// Mercado Livre /shipment_labels: status ready_to_ship with substatus ready_to_print or printed (reprints allowed).
export const LABEL_LIMIT = 50
export function labelPrintable(shipment: { shipmentId?: string | null; shipmentStatus?: string | null; shipmentSubstatus?: string | null; logisticType?: string | null }) {
  return !!shipment.shipmentId && shipment.shipmentStatus === 'ready_to_ship' && ['ready_to_print', 'printed'].includes(shipment.shipmentSubstatus ?? '') && !MARKETPLACE_FULFILLMENT.includes(shipment.logisticType ?? '')
}
export type OrderStatusKey = typeof ORDER_STATUSES[number]

export type MetricOrder = {
  id: string
  accountId: string
  companyId?: string
  marketplace: string
  status: string
  items: { qty: number; unitPrice: number | null; sku?: string | null }[]
  shipping: number
  shippingKnown?: boolean
  financials?: {
    orderTotal?: number | null
    productsTotal?: number
    refundsKnown?: boolean
    returnsKnown?: boolean
    paymentConfirmed: boolean
    discount: number
    refunds: { id: string; amount: number; status: 'pending' | 'confirmed' }[]
    returns: { id: string; status: 'requested' | 'in_progress' | 'completed' | 'cancelled' }[]
  } | null
}

const cents = (amount: number) => Math.round((amount + Number.EPSILON) * 100)
const uniqueOrders = <T extends MetricOrder>(orders: T[]) => [...new Map(orders.map(order => [JSON.stringify([order.companyId ?? '', order.accountId, order.id]), order])).values()]

/** Products after discounts plus buyer shipping, or the marketplace's paid total when that is what it provides. */
export function orderSale(order: MetricOrder): number | null {
  if (order.financials?.orderTotal !== undefined) return order.financials.orderTotal === null ? null : cents(order.financials.orderTotal) / 100
  if (!order.financials || order.shippingKnown === false) return null
  if (order.financials.productsTotal === undefined && order.items.some(item => item.unitPrice === null)) return null
  const products = order.financials.productsTotal !== undefined ? cents(order.financials.productsTotal) : order.items.reduce((total, item) => total + cents(item.unitPrice!) * item.qty, 0) - cents(order.financials.discount)
  return (products + cents(order.shipping)) / 100
}

export function confirmedRefunds(order: MetricOrder): number | null {
  if (!order.financials || order.financials.refundsKnown === false) return null
  const refunds = [...new Map(order.financials.refunds.map(refund => [refund.id, refund])).values()]
  return refunds.filter(refund => refund.status === 'confirmed').reduce((total, refund) => total + cents(refund.amount), 0) / 100
}

export function itemsTotal(order: MetricOrder): number | null {
  if (order.items.some(item => item.unitPrice === null)) return null
  return order.items.reduce((total, item) => total + cents(item.unitPrice!) * item.qty, 0) / 100
}

export type Summary = ReturnType<typeof summarizeOrders>
export function summarizeOrders(input: MetricOrder[]) {
  const orders = uniqueOrders(input)
  const complete = orders.every(order => !!order.financials && (!order.financials.paymentConfirmed || orderSale(order) !== null))
  const refundsComplete = orders.every(order => confirmedRefunds(order) !== null)
  const returnsComplete = orders.every(order => !!order.financials && order.financials.returnsKnown !== false)
  const sales = orders.filter(order => order.financials?.paymentConfirmed)
  const grossCents = sales.reduce((total, order) => total + cents(orderSale(order)!), 0)
  const refundedCents = sales.reduce((total, order) => total + cents(confirmedRefunds(order)!), 0)
  const returnStates = orders.map(order => [...new Map((order.financials?.returns ?? []).map(item => [item.id, item])).values()])
  const refundOrders = sales.filter(order => (confirmedRefunds(order) ?? 0) > 0).length
  const cancelled = orders.filter(order => order.status === 'cancelled')
  return {
    complete,
    gross: complete ? grossCents / 100 : null,
    refunds: complete && refundsComplete ? refundedCents / 100 : null,
    adjusted: complete && refundsComplete ? (grossCents - refundedCents) / 100 : null,
    count: complete ? sales.length : null,
    ticket: complete && sales.length ? grossCents / 100 / sales.length : null,
    refundOrders: refundsComplete ? refundOrders : null,
    cancelled: cancelled.length,
    cancelledValue: cancelled.every(order => orderSale(order) !== null) ? cancelled.reduce((total, order) => total + cents(orderSale(order)!), 0) / 100 : null,
    returns: returnsComplete ? returnStates.filter(states => states.some(item => item.status !== 'cancelled')).length : null,
    returnsPending: returnsComplete ? returnStates.filter(states => states.some(item => item.status === 'requested' || item.status === 'in_progress')).length : null,
    returnsCompleted: returnsComplete ? returnStates.filter(states => states.some(item => item.status === 'completed')).length : null,
  }
}

export function percentageChange(current: number | null, previous: number | null): number | null {
  return current === null || previous === null || previous === 0 ? null : (current - previous) / Math.abs(previous) * 100
}

/** Calendar month (YYYY-MM) of an instant in the given time zone. */
export function monthKey(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(date)
  return `${parts.find(part => part.type === 'year')!.value}-${parts.find(part => part.type === 'month')!.value}`
}

export type DashboardMetrics = {
  orders: number
  summary: Summary
  previous: Summary
  byMarketplace: Record<string, Summary>
  monthly: { month: string; gross: Record<string, number | null> }[]
  statuses: Record<string, number>
}

/** Everything the dashboard shows for one period, its comparison period and the selected channels. */
export function dashboardMetrics<T extends MetricOrder>(current: T[], previous: T[], marketplaces: string[], monthOf: (order: T) => string): DashboardMetrics {
  const orders = uniqueOrders(current)
  const months = [...new Set(orders.map(monthOf))].sort()
  return {
    orders: orders.length,
    summary: summarizeOrders(orders),
    previous: summarizeOrders(previous),
    byMarketplace: Object.fromEntries(marketplaces.map(id => [id, summarizeOrders(orders.filter(order => order.marketplace === id))])),
    monthly: months.map(month => ({ month, gross: Object.fromEntries(marketplaces.map(id => [id, summarizeOrders(orders.filter(order => order.marketplace === id && monthOf(order) === month)).gross])) })),
    statuses: Object.fromEntries(ORDER_STATUSES.map(status => [status, orders.filter(order => order.status === status).length])),
  }
}

const STATUS_LABELS: Record<string, string> = { pending: 'Pendente', paid: 'Pago', shipped: 'Enviado', delivered: 'Entregue', cancelled: 'Cancelado', returned: 'Devolvido' }
const MARKETPLACE_LABELS: Record<string, string> = { mercadolivre: 'Mercado Livre', magalu: 'Magalu', amazon: 'Amazon', shopee: 'Shopee' }
export const CSV_HEADER = ['Pedido', 'Data', 'Canal', 'Conta', 'Situação', 'Produtos', 'Frete do comprador', 'Total do pedido', 'Reembolsos confirmados', 'Pagamento confirmado', 'SKUs', 'Prazo de envio', 'Enviado em']

export type ExportOrder = MetricOrder & { date: string | Date; operations?: { shipBy?: string | null; shippedAt?: string | null } | null }
const decimal = (value: number | null) => value === null ? '' : value.toFixed(2).replace('.', ',')
// Spreadsheet programs run cells starting with these characters as formulas.
const cell = (value: string) => { const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value; return /[;"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe }

/** One CSV row (semicolon separated, comma decimals) for spreadsheet programs set to Portuguese. */
export function csvRow(order: ExportOrder, accountName: string, timeZone: string) {
  const when = (value: string | Date | null | undefined) => value ? new Intl.DateTimeFormat('pt-BR', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : ''
  const products = order.financials?.productsTotal !== undefined ? order.financials.productsTotal : order.financials && order.financials.orderTotal === undefined && itemsTotal(order) !== null ? (cents(itemsTotal(order)!) - cents(order.financials.discount)) / 100 : null
  return [
    order.id, when(order.date), MARKETPLACE_LABELS[order.marketplace] ?? order.marketplace, accountName, STATUS_LABELS[order.status] ?? order.status,
    decimal(products), order.shippingKnown === false ? '' : decimal(order.shipping), decimal(orderSale(order)), decimal(confirmedRefunds(order)),
    order.financials ? order.financials.paymentConfirmed ? 'Sim' : 'Não' : '',
    [...new Set(order.items.map(item => item.sku).filter((sku): sku is string => !!sku))].join(', '),
    when(order.operations?.shipBy), when(order.operations?.shippedAt),
  ].map(cell).join(';')
}
export const csvHeader = () => '﻿' + CSV_HEADER.map(cell).join(';')
