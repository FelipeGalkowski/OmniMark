import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Orders from './Orders'
import { AuthContext } from './auth'
import type { Account, Order } from './data'
import { apiSource, localSource } from './orders-source'

const account: Account = { id: 'account', companyId: 'company', marketplace: 'magalu', name: 'Loja', status: 'connected', lastSync: new Date() }
const order = (id: string, date: Date, changes: Partial<Order> = {}): Order => ({ id, companyId: 'company', accountId: 'account', marketplace: 'magalu', date, status: 'paid',
  items: [{ name: 'Produto', qty: 1, unitPrice: 10 }], shipping: 2.5, financials: { paymentConfirmed: true, discount: 0, refunds: [], returns: [] }, ...changes })
const filters = { accountIds: ['account'], marketplaces: ['magalu' as const], statuses: ['paid' as const], from: new Date(2026, 10, 1), until: new Date(2026, 11, 1), search: '' }
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Fonte de pedidos', () => {
  it('filtra, ordena e pagina na demonstração como o servidor', () => {
    const source = localSource([order('A', new Date(2026, 10, 2)), order('B', new Date(2026, 10, 3)), order('C', new Date(2026, 10, 3), { status: 'cancelled' }), order('D', new Date(2026, 11, 1)), order('E', new Date(2026, 10, 5), { companyId: 'other' })], 'company')
    const page = source.list({ ...filters, page: 1, pageSize: 1 }) as any
    expect(page).toMatchObject({ total: 2, imported: 4 })
    expect(page.orders.map((item: Order) => item.id)).toEqual(['B'])
    expect((source.list({ ...filters, search: ' a ', page: 1, pageSize: 10 }) as any).orders.map((item: Order) => item.id)).toEqual(['A'])
    const metrics = source.metrics({ ...filters, previousFrom: new Date(2026, 9, 1), previousUntil: new Date(2026, 10, 1) }) as any
    expect(metrics.summary).toMatchObject({ gross: 37.5, count: 3, cancelled: 1 })
    expect(metrics.monthly).toEqual([{ month: '2026-11', gross: { magalu: 37.5 } }])
  })
  it('consulta o servidor com os filtros e o fuso do navegador', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ orders: [{ ...order('A', new Date()), date: '2026-11-02T10:00:00.000Z' }], total: 41, imported: 50 })))
    vi.stubGlobal('fetch', fetch)
    const page = await apiSource('company', 'v1').list({ ...filters, search: ' 12 ', page: 3, pageSize: 20 })
    const url = new URL((fetch.mock.calls[0] as any)[0], 'https://app.test')
    expect(url.pathname).toBe('/api/companies/company/orders')
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: filters.from.toISOString(), to: filters.until.toISOString(), accounts: 'account', marketplaces: 'magalu', statuses: 'paid', search: '12', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, page: '3', pageSize: '20' })
    expect(page.orders[0].date).toEqual(new Date('2026-11-02T10:00:00.000Z'))
    expect(page.total).toBe(41)
  })
  it('exporta a planilha com os filtros da tela', async () => {
    const create = vi.fn(() => 'blob:pedidos'), click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }))
    const source = localSource([order('PEDIDO-1', new Date()), order('PEDIDO-2', new Date(), { status: 'cancelled' })], 'company')
    const exportCsv = vi.spyOn(source, 'exportCsv')
    render(<AuthContext.Provider value={{ user: { id: 'u', name: 'Teste', email: 'test@example.test', isDemoUser: false }, updateUser: async () => {} }}><Orders companyId="company" accounts={[account]} source={source} /></AuthContext.Provider>)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Exportar planilha' }))
    await waitFor(() => expect(click).toHaveBeenCalled())
    const blob = await exportCsv.mock.results[0].value as Blob
    const text = await blob.text()
    expect(text.split('\r\n')[0]).toContain('Pedido;Data;Canal;Conta')
    expect(text).toContain('PEDIDO-1;')
    expect(text).toContain(';Loja;Pago;10,00;2,50;12,50;0,00;Sim;')
    expect(text).toContain('PEDIDO-2;')
  })
})
