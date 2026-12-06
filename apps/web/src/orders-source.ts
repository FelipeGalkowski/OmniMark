import { useEffect, useMemo, useRef, useState } from 'react'
import { csvHeader, csvRow, dashboardMetrics, monthKey, type DashboardMetrics } from '../../api/src/order-metrics'
import { api, ApiError, orderFromApi, type OrderRecord } from './api'
import type { MarketplaceId, Order, OrderStatus } from './data'

export type Selection = { accountIds: string[]; marketplaces: MarketplaceId[] }
export type OrderFilters = Selection & { statuses: OrderStatus[]; from: Date; until: Date; search: string }
export type OrderQuery = OrderFilters & { page: number; pageSize: number }
export type MetricsQuery = Selection & { from: Date; until: Date; previousFrom: Date; previousUntil: Date }
export type OrderPage = { orders: Order[]; total: number; imported: number }
export type Metrics = DashboardMetrics & { imported: number }

/** Where the order screens read from: the API for real companies, memory for the demo. */
export interface OrderSource {
  /** Changes whenever the data behind the source may have changed. */
  key: string
  list(query: OrderQuery): OrderPage | Promise<OrderPage>
  metrics(query: MetricsQuery): Metrics | Promise<Metrics>
  exportCsv(filters: OrderFilters, accountName: (id: string) => string): Blob | Promise<Blob>
}

export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'
export const monthOf = (date: Date, timeZone = browserTimeZone()) => monthKey(date, timeZone)
const csvBlob = (lines: string[]) => new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' })

let instances = 0
export function localSource(orders: Order[], companyId?: string): OrderSource {
  const key = `local-${++instances}`
  const owned = orders.filter(order => !companyId || order.companyId === companyId)
  const inSelection = (order: Order, query: Selection) => query.accountIds.includes(order.accountId) && query.marketplaces.includes(order.marketplace)
  const inPeriod = (order: Order, from: Date, until: Date) => order.date >= from && order.date < until
  const matching = (query: OrderFilters) => {
    const term = query.search.trim().toLowerCase()
    return owned.filter(order => inSelection(order, query) && query.statuses.includes(order.status) && inPeriod(order, query.from, query.until) && (!term || order.id.toLowerCase().includes(term)))
      .sort((a, b) => b.date.getTime() - a.date.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  }
  return {
    key,
    list(query) {
      const found = matching(query)
      return { orders: found.slice((query.page - 1) * query.pageSize, query.page * query.pageSize), total: found.length, imported: owned.length }
    },
    metrics(query) {
      const within = (from: Date, until: Date) => owned.filter(order => inSelection(order, query) && inPeriod(order, from, until))
      const timeZone = browserTimeZone()
      return { ...dashboardMetrics(within(query.from, query.until), within(query.previousFrom, query.previousUntil), query.marketplaces, order => monthKey(order.date, timeZone)), imported: owned.length }
    },
    exportCsv(filters, accountName) {
      const timeZone = browserTimeZone()
      return csvBlob([csvHeader(), ...matching(filters).map(order => csvRow(order, accountName(order.accountId), timeZone))])
    },
  }
}

function params(values: Record<string, string | number>) {
  return new URLSearchParams(Object.entries(values).map(([name, value]) => [name, String(value)])).toString()
}
const filterParams = (filters: OrderFilters) => ({ from: filters.from.toISOString(), to: filters.until.toISOString(), accounts: filters.accountIds.join(','), marketplaces: filters.marketplaces.join(','), statuses: filters.statuses.join(','), ...(filters.search.trim() ? { search: filters.search.trim() } : {}), timeZone: browserTimeZone() })

export function apiSource(companyId: string, version: string): OrderSource {
  const base = `/companies/${companyId}`
  return {
    key: `api-${companyId}-${version}`,
    async list(query) {
      const result = await api<{ orders: OrderRecord[]; total: number; imported: number }>(`${base}/orders?${params({ ...filterParams(query), page: query.page, pageSize: query.pageSize })}`)
      return { ...result, orders: result.orders.map(orderFromApi) }
    },
    metrics(query) {
      return api<Metrics>(`${base}/orders/metrics?${params({ from: query.from.toISOString(), to: query.until.toISOString(), previousFrom: query.previousFrom.toISOString(), previousTo: query.previousUntil.toISOString(), accounts: query.accountIds.join(','), marketplaces: query.marketplaces.join(','), timeZone: browserTimeZone() })}`)
    },
    async exportCsv(filters) {
      let response: Response
      try { response = await fetch(`/api${base}/orders/export?${params(filterParams(filters))}`, { credentials: 'include' }) }
      catch { throw new ApiError('Não foi possível acessar o servidor. Verifique sua conexão e tente novamente.', 0) }
      if (!response.ok) throw new ApiError((await response.json().catch(() => null))?.error ?? 'Não foi possível exportar os pedidos.', response.status)
      return response.blob()
    },
  }
}

/** Runs a source call, synchronously when it can; keeps the last result on screen while the next one loads. */
export function useSourced<T>(load: () => T | Promise<T>, key: string): { data: T | undefined; loading: boolean; error: Error | null } {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const result = useMemo(load, [key])
  const [settled, setSettled] = useState<{ result: unknown; data?: T; error?: Error } | null>(null)
  const last = useRef<T | undefined>(undefined)
  useEffect(() => {
    if (!(result instanceof Promise)) return
    let live = true
    result.then(data => { if (live) setSettled({ result, data }) }, (error: Error) => { if (live) setSettled({ result, error }) })
    return () => { live = false }
  }, [result])
  if (!(result instanceof Promise)) { last.current = result; return { data: result, loading: false, error: null } }
  if (settled?.result === result) {
    if (!settled.error) last.current = settled.data
    return { data: last.current, loading: false, error: settled.error ?? null }
  }
  return { data: last.current, loading: true, error: null }
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.appendChild(link); link.click(); link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
