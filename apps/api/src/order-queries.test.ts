import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerOrderQueries } from './order-queries.js'
import { csvRow, dashboardMetrics, monthKey } from './order-metrics.js'

const companyId = '11111111-1111-4111-8111-111111111111'
const ml = '22222222-2222-4222-8222-222222222222', magalu = '33333333-3333-4333-8333-333333333333'
const order = (id: string, accountId: string, marketplace: string, date: string, changes: Record<string, unknown> = {}) => ({
  id, accountId, marketplace, date, status: 'paid', items: [{ name: 'Produto', qty: 2, unitPrice: 10.05, sku: 'SKU-1' }], shipping: 5, shippingKnown: true,
  financials: { paymentConfirmed: true, discount: 0, productsTotal: 20.1, refunds: [{ id: 'r1', amount: 0.1, status: 'confirmed' }], returns: [], returnsKnown: true },
  operations: { shipBy: '2026-12-02T02:59:59.999Z', shippedAt: null }, ...changes,
})
const range = 'from=2026-11-01T03:00:00.000Z&to=2026-12-01T03:00:00.000Z'

let app: ReturnType<typeof Fastify>, db: any, rows: any[]
beforeEach(async () => {
  vi.stubEnv('MAGALU_ENVIRONMENT', 'sandbox')
  rows = []
  db = {
    companyMember: { findUnique: vi.fn(async () => ({ role: 'VIEWER' })) },
    marketplaceAccount: { findMany: vi.fn(async () => [{ id: ml, marketplace: 'MERCADO_LIVRE', label: 'Loja ML' }, { id: magalu, marketplace: 'MAGALU', label: '=Loja; "Magalu"' }]) },
    order: { count: vi.fn(async () => rows.length), findMany: vi.fn(async () => rows.map(snapshot => ({ snapshot, accountId: snapshot.accountId }))) },
  }
  app = Fastify()
  app.setErrorHandler((error: any, _req: any, reply: any) => reply.code(error.name === 'ZodError' ? 400 : 500).send({ error: error.message }))
  registerOrderQueries(app, db, async (req: any) => { req.currentUser = { id: 'user' } })
})
afterEach(async () => { await app.close(); vi.unstubAllEnvs() })

it('lista uma página de pedidos filtrada no banco, dentro da empresa e do ambiente ativo', async () => {
  rows = [order('1', ml, 'mercadolivre', '2026-11-20T12:00:00.000Z')]
  const response = await app.inject(`/companies/${companyId}/orders?${range}&marketplaces=mercadolivre&statuses=paid,shipped&search=%201%20&page=2&pageSize=10`)
  expect(response.statusCode).toBe(200)
  expect(response.headers['cache-control']).toBe('no-store')
  expect(db.marketplaceAccount.findMany.mock.calls[0][0].where).toEqual({ companyId, OR: [{ marketplace: { notIn: ['MAGALU', 'SHOPEE'] } }, { marketplace: 'MAGALU', environment: 'SANDBOX' }, { marketplace: 'SHOPEE', environment: 'SANDBOX' }] })
  const list = db.order.findMany.mock.calls[0][0]
  expect(list.where).toEqual({ accountId: { in: [ml] }, orderedAt: { gte: new Date('2026-11-01T03:00:00.000Z'), lt: new Date('2026-12-01T03:00:00.000Z') }, status: { in: ['paid', 'shipped'] }, externalId: { contains: '1', mode: 'insensitive' } })
  expect(list).toMatchObject({ skip: 10, take: 10, orderBy: [{ orderedAt: 'desc' }, { externalId: 'desc' }] })
  // "imported" counts every account of the company, regardless of filters.
  expect(db.order.count.mock.calls.map(([args]: any[]) => args.where.accountId)).toContainEqual({ in: [ml, magalu] })
  expect(response.json()).toMatchObject({ total: 1, page: 2, pageSize: 10, imported: 1, orders: [{ id: '1', companyId, accountId: ml }] })
})
it('trata seleção vazia como nenhum pedido e recusa filtros ou períodos inválidos', async () => {
  await app.inject(`/companies/${companyId}/orders?${range}&accounts=&statuses=`)
  expect(db.order.findMany.mock.calls[0][0].where).toMatchObject({ accountId: { in: [] }, status: { in: [] } })
  for (const query of ['', 'from=2026-12-01T00:00:00Z&to=2026-11-01T00:00:00Z', 'from=2020-01-01T00:00:00Z&to=2026-01-01T00:00:00Z', `${range}&marketplaces=ebay`, `${range}&accounts=abc`, `${range}&pageSize=500`, `${range}&timeZone=Lua/Base`])
    expect((await app.inject(`/companies/${companyId}/orders?${query}`)).statusCode, query).toBe(400)
})
it('nega acesso a quem não é membro da empresa', async () => {
  db.companyMember.findUnique.mockResolvedValue(null)
  for (const path of ['orders', 'orders/metrics', 'orders/export', 'shipping/summary'])
    expect((await app.inject(`/companies/${companyId}/${path}?${range}&previousFrom=2026-10-01T03:00:00Z&previousTo=2026-11-01T03:00:00Z`)).statusCode).toBe(404)
  expect(db.order.findMany).not.toHaveBeenCalled()
})
it('calcula os indicadores no servidor com centavos, comparação e meses no fuso pedido', async () => {
  const current = [order('1', ml, 'mercadolivre', '2026-11-01T02:30:00.000Z'), order('2', magalu, 'magalu', '2026-11-20T12:00:00.000Z', { status: 'cancelled' })]
  rows = current
  db.order.findMany.mockImplementation(async (args: any) => (args.where.orderedAt.gte.getTime() === Date.parse('2026-10-01T03:00:00Z') ? [order('0', ml, 'mercadolivre', '2026-10-10T12:00:00Z')] : current).map(snapshot => ({ snapshot, accountId: snapshot.accountId })))
  const response = await app.inject(`/companies/${companyId}/orders/metrics?${range}&previousFrom=2026-10-01T03:00:00Z&previousTo=2026-11-01T03:00:00Z&timeZone=America/Sao_Paulo`)
  expect(response.statusCode).toBe(200)
  const body = response.json()
  expect(body.summary).toMatchObject({ complete: true, gross: 50.2, refunds: 0.2, adjusted: 50, count: 2, cancelled: 1 })
  expect(body.previous).toMatchObject({ gross: 25.1, count: 1 })
  expect(body.byMarketplace.magalu).toMatchObject({ gross: 25.1 })
  // 02:30 UTC on Nov 1st is still October 31st in São Paulo.
  expect(body.monthly).toEqual([{ month: '2026-10', gross: { mercadolivre: 25.1, magalu: 0, amazon: 0, shopee: 0 } }, { month: '2026-11', gross: { mercadolivre: 0, magalu: 25.1, amazon: 0, shopee: 0 } }])
  expect(body.statuses).toMatchObject({ paid: 1, cancelled: 1, delivered: 0 })
  expect(body).toMatchObject({ orders: 2, imported: 2 })
})
it('exporta os pedidos filtrados em planilha sem permitir fórmulas', async () => {
  rows = [order('1', magalu, 'magalu', '2026-11-20T12:00:00.000Z', { shippingKnown: false })]
  const response = await app.inject(`/companies/${companyId}/orders/export?${range}`)
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-type']).toBe('text/csv; charset=utf-8')
  expect(response.headers['content-disposition']).toBe('attachment; filename="pedidos.csv"')
  const [header, line] = response.body.split('\r\n')
  expect(header.startsWith('﻿Pedido;Data;Canal;Conta;Situação;Produtos')).toBe(true)
  expect(line).toBe(`1;20/11/2026, 09:00;Magalu;"'=Loja; ""Magalu""";Pago;20,10;;;0,10;Sim;SKU-1;01/12/2026, 23:59;`)
  db.order.count.mockResolvedValue(20001)
  expect((await app.inject(`/companies/${companyId}/orders/export?${range}`)).statusCode).toBe(413)
})
it('resume a expedição: a enviar, atrasados, sem prazo e enviados no período, sem fulfillment', async () => {
  db.order.count.mockResolvedValue(3)
  const response = await app.inject(`/companies/${companyId}/shipping/summary?${range}&marketplaces=magalu`)
  expect(response.json()).toEqual({ orders: 3, toShip: 3, late: 3, noDeadline: 3, shipped: 3 })
  const [orders, toShip, late, noDeadline, shipped] = db.order.count.mock.calls.map(([args]: any[]) => args.where)
  const awaiting = { accountId: { in: [magalu] }, status: 'paid', shippedAt: null, OR: [{ logisticType: null }, { logisticType: { notIn: ['fulfillment', 'fulfilled_by_shopee'] } }] }
  expect(orders).toEqual({ accountId: { in: [magalu] }, orderedAt: { gte: new Date('2026-11-01T03:00:00.000Z'), lt: new Date('2026-12-01T03:00:00.000Z') } })
  expect(toShip).toEqual(awaiting)
  expect(late).toEqual({ ...awaiting, shipBy: { lt: expect.any(Date) } })
  expect(noDeadline).toEqual({ ...awaiting, shipBy: null })
  expect(shipped).toEqual({ accountId: { in: [magalu] }, shippedAt: { gte: new Date('2026-11-01T03:00:00.000Z'), lt: new Date('2026-12-01T03:00:00.000Z') } })
})
it('lista os pedidos de cada card da expedição, do mais urgente ao menos urgente', async () => {
  rows = [order('1', ml, 'mercadolivre', '2026-11-20T12:00:00.000Z')]
  const response = await app.inject(`/companies/${companyId}/shipping/orders?${range}&view=late&marketplaces=mercadolivre`)
  expect(response.json()).toMatchObject({ total: 1, page: 1, pageSize: 50, orders: [{ id: '1', companyId, operations: { shipBy: '2026-12-02T02:59:59.999Z' } }] })
  const list = db.order.findMany.mock.calls[0][0]
  expect(list.where).toMatchObject({ accountId: { in: [ml] }, status: 'paid', shippedAt: null, shipBy: { lt: expect.any(Date) } })
  expect(list.orderBy).toEqual([{ shipBy: { sort: 'asc', nulls: 'last' } }, { orderedAt: 'asc' }, { externalId: 'asc' }])
  await app.inject(`/companies/${companyId}/shipping/orders?${range}&view=shipped`)
  expect(db.order.findMany.mock.calls[1][0]).toMatchObject({ where: { shippedAt: { gte: new Date('2026-11-01T03:00:00.000Z') } }, orderBy: [{ shippedAt: 'desc' }, { externalId: 'desc' }] })
  expect((await app.inject(`/companies/${companyId}/shipping/orders?${range}&view=all`)).statusCode).toBe(400)
})
it('agrupa meses por fuso e mantém valores desconhecidos vazios na planilha', () => {
  expect(monthKey(new Date('2026-01-01T02:00:00Z'), 'America/Sao_Paulo')).toBe('2025-12')
  expect(monthKey(new Date('2026-01-01T02:00:00Z'), 'UTC')).toBe('2026-01')
  const unknown = { ...order('X', ml, 'mercadolivre', '2026-11-20T12:00:00Z'), financials: null, items: [{ qty: 1, unitPrice: null }] }
  expect(csvRow(unknown, 'Loja', 'UTC')).toBe('X;20/11/2026, 12:00;Mercado Livre;Loja;Pago;;5,00;;;;;02/12/2026, 02:59;')
  const metrics = dashboardMetrics([unknown], [], ['mercadolivre'], () => '2026-11')
  expect(metrics.summary).toMatchObject({ complete: false, gross: null, count: null })
  expect(metrics.monthly).toEqual([{ month: '2026-11', gross: { mercadolivre: null } }])
})
