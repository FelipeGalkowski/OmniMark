import type { MarketplaceId, Order } from './data'
// The API computes real indicators with these same rules; the demo computes them here.
export { orderSale, confirmedRefunds, summarizeOrders, percentageChange } from '../../api/src/order-metrics'

const uniqueOrders = (orders: Order[]) => [...new Map(orders.map(order => [JSON.stringify([order.companyId, order.accountId, order.id]), order])).values()]

export function periodBounds(from: Date, to: Date) {
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate())
  const end = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)
  const days = Math.round((Date.UTC(to.getFullYear(), to.getMonth(), to.getDate()) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000) + 1
  const previousStart = new Date(start)
  previousStart.setDate(previousStart.getDate() - days)
  return { start, end, previousStart, previousEnd: start }
}

export function selectOrders(orders: Order[], filters: { companyId: string; accountIds: string[]; marketplaces: MarketplaceId[]; from: Date; until: Date }) {
  return uniqueOrders(orders).filter(order => order.companyId === filters.companyId && filters.accountIds.includes(order.accountId) && filters.marketplaces.includes(order.marketplace) && order.date >= filters.from && order.date < filters.until)
}
