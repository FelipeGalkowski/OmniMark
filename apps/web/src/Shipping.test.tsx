import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Shipping from './Shipping'
import { AuthContext } from './auth'
import type { Account, Order } from './data'
import { localSource } from './orders-source'

const now = new Date()
const account: Account = { id: 'account', companyId: 'company', marketplace: 'mercadolivre', name: 'Loja ML', status: 'connected', lastSync: now }
const hours = (value: number) => new Date(now.getTime() + value * 3600000).toISOString()
const order = (id: string, operations: Order['operations'], status: Order['status'] = 'paid'): Order => ({ id, companyId: 'company', accountId: 'account', marketplace: 'mercadolivre', date: new Date(now.getTime() - 3 * 86400000), status,
  items: [{ name: 'Fone', qty: 2, unitPrice: 50, sku: 'FONE-1' }], shipping: 0, operations, financials: { paymentConfirmed: true, discount: 0, refunds: [], returns: [] } })
const orders = [
  order('LATE', { shipmentId: 'S1', shipmentStatus: 'ready_to_ship', shipBy: hours(-5), logisticType: 'drop_off', shipmentSubstatus: 'ready_to_print' }),
  order('SOON', { shipBy: hours(30), logisticType: 'cross_docking', carrier: 'Correios' }),
  order('NO-DEADLINE', { logisticType: null }),
  order('FULL', { shipBy: hours(-5), logisticType: 'fulfillment' }),
  order('SENT', { shipBy: hours(-40), shippedAt: hours(-2) }, 'shipped'),
]
const view = (source = localSource(orders, 'company'), canEdit = true) => render(<AuthContext.Provider value={{ user: { id: 'u', name: 'Teste', email: 'test@example.test', isDemoUser: false }, updateUser: async () => {} }}><Shipping companyId="company" accounts={[account]} source={source} canEdit={canEdit} /></AuthContext.Provider>)
const rows = () => within(screen.getByRole('table', { name: 'Pedidos da expedição' })).getAllByRole('row').slice(1).map(row => row.textContent)

describe('Expedição', () => {
  it('mostra os cards e a fila a enviar do prazo mais próximo ao sem prazo, sem pedidos Full', () => {
    view()
    expect(screen.getByRole('button', { name: 'A enviar: 3' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Em atraso: 1' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Enviados no período: 1' })).toBeTruthy()
    expect(screen.getByText(/1 pedidos a enviar sem prazo informado/)).toBeTruthy()
    const list = rows()
    expect(list.map(text => text?.slice(0, 4))).toEqual(['LATE', 'SOON', 'NO-D'])
    expect(list[0]).toContain('atrasado')
    expect(list[0]).toContain('Etiqueta a imprimir')
    expect(list[0]).toContain('2× Fone · FONE-1')
    expect(list[1]).toContain('Correios')
    expect(list[2]).toContain('Sem prazo informado')
  })
  it('abre os atrasados e os enviados pelos cards', async () => {
    view()
    const action = userEvent.setup()
    await action.click(screen.getByRole('button', { name: 'Em atraso: 1' }))
    expect(rows().map(text => text?.slice(0, 4))).toEqual(['LATE'])
    await action.click(screen.getByRole('button', { name: 'Enviados no período: 1' }))
    expect(rows().map(text => text?.slice(0, 4))).toEqual(['SENT'])
    expect(screen.getByText('Enviado em')).toBeTruthy()
  })
  it('baixa as etiquetas do Mercado Livre só dos envios prontos para despacho', async () => {
    const source = localSource(orders, 'company')
    const labels = vi.fn(async () => new Blob(['%PDF'], { type: 'application/pdf' }))
    const createObjectURL = vi.fn(() => 'blob:etiqueta'); const revokeObjectURL = vi.fn()
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    view({ ...source, labels })
    const action = userEvent.setup()
    expect((screen.getByRole('checkbox', { name: 'Selecionar etiqueta do pedido SOON' }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Baixar etiquetas' }) as HTMLButtonElement).disabled).toBe(true)
    await action.click(screen.getByRole('checkbox', { name: 'Selecionar etiquetas desta página' }))
    await action.selectOptions(screen.getByRole('combobox', { name: 'Formato da etiqueta' }), 'zpl2')
    await action.click(screen.getByRole('button', { name: 'Baixar etiquetas' }))
    expect(labels).toHaveBeenCalledWith('account', ['LATE'], 'zpl2')
    expect(click).toHaveBeenCalledTimes(1)
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('etiquetas-loja-ml.pdf')
    expect(await screen.findByRole('status')).toBeTruthy()
    click.mockRestore()
  })
  it('mostra o erro do servidor e esconde as etiquetas de quem só visualiza', async () => {
    const source = localSource(orders, 'company')
    const { unmount } = view({ ...source, labels: async () => { throw new Error('O Mercado Livre não liberou a etiqueta.') } })
    const action = userEvent.setup()
    await action.click(screen.getByRole('checkbox', { name: 'Selecionar etiqueta do pedido LATE' }))
    await action.click(screen.getByRole('button', { name: 'Baixar etiquetas' }))
    expect((await screen.findByRole('alert')).textContent).toContain('não liberou')
    unmount()
    view(source, false)
    expect(screen.queryByRole('button', { name: 'Baixar etiquetas' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })
})
