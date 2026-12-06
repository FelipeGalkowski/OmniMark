// Runs against a real, throwaway PostgreSQL database already migrated (CI: scripts/check-migrations.sh).
// Skipped unless TEST_DATABASE_URL is set; it deletes every user, company and order in that database.
import Fastify from 'fastify'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { emptyOperations, saveOrders } from './order-store.js'
import { registerOrderQueries } from './order-queries.js'

const url = process.env.TEST_DATABASE_URL
const ids = { user: '10000000-0000-4000-8000-000000000001', company: '10000000-0000-4000-8000-000000000002', ml: '10000000-0000-4000-8000-000000000003', shopee: '10000000-0000-4000-8000-000000000004', inactive: '10000000-0000-4000-8000-000000000005' }
const day = (value: string) => new Date(`${value}T15:00:00.000Z`)
function snapshot(id: string, date: string, changes: { status?: string; operations?: Partial<ReturnType<typeof emptyOperations>>; shipping?: number; refunds?: { id: string; amount: number; status: 'confirmed' }[] } = {}) {
  return {
    id, marketplace: 'mercadolivre', date: day(date).toISOString(), status: changes.status ?? 'paid', shipping: changes.shipping ?? 20.45, shippingKnown: true,
    items: [{ name: 'Produto ç', qty: 2, unitPrice: 50.05, sku: 'SKU-1', listingId: 'MLB1', saleFee: 6.01 }],
    financials: { paymentConfirmed: true, discount: 0, productsTotal: 100.1, refunds: changes.refunds ?? [], refundsKnown: true, returns: [], returnsKnown: true },
    operations: { ...emptyOperations(changes.status ?? 'paid'), ...changes.operations },
  }
}

describe.skipIf(!url)('Banco PostgreSQL real', () => {
  let db: PrismaClient
  let app: ReturnType<typeof Fastify>
  const range = 'from=2026-11-01T03:00:00.000Z&to=2026-12-01T03:00:00.000Z'
  const save = (accountId: string, orders: ReturnType<typeof snapshot>[]) => db.$transaction(tx => saveOrders(tx as any, accountId, orders, order => order.financials.productsTotal + order.shipping))

  beforeAll(async () => {
    if (!/_check|test/.test(new URL(url!).pathname)) throw new Error('TEST_DATABASE_URL deve apontar para um banco descartável de teste.')
    vi.stubEnv('MAGALU_ENVIRONMENT', 'sandbox'); vi.stubEnv('SHOPEE_ENVIRONMENT', 'sandbox')
    db = new PrismaClient({ datasources: { db: { url } } })
    await db.orderItem.deleteMany(); await db.order.deleteMany(); await db.marketplaceAccount.deleteMany(); await db.companyMember.deleteMany(); await db.company.deleteMany(); await db.user.deleteMany()
    await db.user.create({ data: { id: ids.user, name: 'Teste', email: 'integration@example.test', passwordHash: 'not-a-password' } })
    await db.company.create({ data: { id: ids.company, name: 'Empresa', memberships: { create: { userId: ids.user, role: 'VIEWER' } } } })
    await db.marketplaceAccount.createMany({ data: [
      { id: ids.ml, companyId: ids.company, marketplace: 'MERCADO_LIVRE', externalId: 'ml', label: 'Loja ML', status: 'CONNECTED' },
      { id: ids.shopee, companyId: ids.company, marketplace: 'SHOPEE', environment: 'SANDBOX', externalId: 'shopee', label: 'Loja Shopee', status: 'CONNECTED' },
      // Magalu production while the server runs the Magalu sandbox: never shown.
      { id: ids.inactive, companyId: ids.company, marketplace: 'MAGALU', externalId: 'magalu', label: 'Magalu produção', status: 'CONNECTED' },
    ] })
    app = Fastify()
    registerOrderQueries(app, db, async (req: any) => { req.currentUser = { id: ids.user } })
  })
  afterAll(async () => { await app?.close(); await db?.$disconnect(); vi.unstubAllEnvs() })

  it('grava colunas com centavos e não regrava snapshot igual lido do JSONB', async () => {
    const first = snapshot('ABC-1', '2026-11-10', { operations: { shipBy: '2026-11-12T02:59:59.999Z', logisticType: 'drop_off', sellerShippingCost: 15.9, carrier: 'Correios' } })
    expect(await save(ids.ml, [first])).toBe(1)
    const stored = await db.order.findUniqueOrThrow({ where: { accountId_externalId: { accountId: ids.ml, externalId: 'ABC-1' } }, include: { items: true } })
    expect(stored.buyerShipping?.toString()).toBe('20.45')
    expect(stored.grossAmount?.toString()).toBe('120.55')
    expect(stored.sellerShippingCost?.toString()).toBe('15.9')
    expect(stored.marketplaceFee).toBeNull()
    expect(stored.shipBy?.toISOString()).toBe('2026-11-12T02:59:59.999Z')
    expect(stored.items).toMatchObject([{ title: 'Produto ç', quantity: 2, externalSku: 'SKU-1', listingId: 'MLB1' }])
    expect(stored.items[0].unitPrice?.toString()).toBe('50.05')
    // The same content, rebuilt in another key order, writes nothing.
    expect(await save(ids.ml, [JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(first).reverse())))])).toBe(0)
    expect(await save(ids.ml, [{ ...first, status: 'shipped' }])).toBe(1)
    expect((await db.orderItem.count({ where: { orderId: stored.id } }))).toBe(1)
    await save(ids.ml, [first])
  })

  it('filtra, pagina e busca pedidos no banco', async () => {
    await save(ids.ml, [
      snapshot('abc-2', '2026-11-11'), snapshot('XYZ-3', '2026-11-12', { status: 'cancelled' }),
      snapshot('OLD-1', '2026-10-15', { refunds: [{ id: 'r', amount: 10, status: 'confirmed' }] }),
    ])
    await save(ids.shopee, [{ ...snapshot('SHP-1', '2026-11-13'), marketplace: 'shopee' }])
    await save(ids.inactive, [{ ...snapshot('MGL-1', '2026-11-14'), marketplace: 'magalu' }])
    const list = async (query: string) => (await app.inject(`/companies/${ids.company}/orders?${range}&${query}`)).json()
    const all = await list('pageSize=2')
    expect(all).toMatchObject({ total: 4, imported: 5 })
    expect(all.orders.map((order: any) => order.id)).toEqual(['SHP-1', 'XYZ-3'])
    expect((await list('pageSize=2&page=2')).orders.map((order: any) => order.id)).toEqual(['abc-2', 'ABC-1'])
    expect((await list('search=ABC')).orders.map((order: any) => order.id)).toEqual(['abc-2', 'ABC-1'])
    expect((await list('statuses=cancelled')).total).toBe(1)
    expect((await list('marketplaces=shopee')).total).toBe(1)
    expect((await list('accounts=')).total).toBe(0)
    expect((await list(`accounts=${ids.inactive}`)).total).toBe(0)
  })

  it('calcula indicadores e exporta com os dados gravados', async () => {
    const metrics = (await app.inject(`/companies/${ids.company}/orders/metrics?${range}&previousFrom=2026-10-01T03:00:00.000Z&previousTo=2026-11-01T03:00:00.000Z&marketplaces=mercadolivre,shopee`)).json()
    expect(metrics.summary).toMatchObject({ complete: true, gross: 482.2, count: 4, cancelled: 1 })
    expect(metrics.previous).toMatchObject({ gross: 120.55, refunds: 10, adjusted: 110.55 })
    expect(metrics.byMarketplace.shopee.gross).toBe(120.55)
    const csv = (await app.inject(`/companies/${ids.company}/orders/export?${range}&marketplaces=shopee`)).body.split('\r\n')
    expect(csv[1]).toBe('SHP-1;13/11/2026, 12:00;Shopee;Loja Shopee;Pago;100,10;20,45;120,55;0,00;Sim;SKU-1;;')
  })

  it('conta a expedição sem incluir fulfillment, com prazo vencido e sem prazo', async () => {
    const past = new Date(Date.now() - 86400000).toISOString(), future = new Date(Date.now() + 86400000).toISOString()
    await save(ids.ml, [
      snapshot('SHIP-LATE', '2026-11-20', { operations: { shipBy: past } }),
      snapshot('SHIP-OK', '2026-11-20', { operations: { shipBy: future, logisticType: 'drop_off' } }),
      snapshot('SHIP-FULL', '2026-11-20', { operations: { shipBy: past, logisticType: 'fulfillment' } }),
      snapshot('SHIP-DONE', '2026-11-20', { status: 'shipped', operations: { shipBy: past, shippedAt: '2026-11-21T13:00:00.000Z' } }),
    ])
    const summary = (await app.inject(`/companies/${ids.company}/shipping/summary?${range}&marketplaces=mercadolivre`)).json()
    // Waiting to ship, whatever the order date: ABC-1 and SHIP-LATE (deadline passed), abc-2 and OLD-1 (no deadline), SHIP-OK.
    // SHIP-FULL is shipped by the marketplace; XYZ-3 is cancelled; SHIP-DONE was handed over within the period.
    expect(summary).toEqual({ orders: 7, toShip: 5, late: 2, noDeadline: 2, shipped: 1 })
    const view = async (name: string) => (await app.inject(`/companies/${ids.company}/shipping/orders?${range}&marketplaces=mercadolivre&view=${name}`)).json().orders.map((order: any) => order.id)
    // Deadlines first (oldest first), orders without a deadline last.
    expect(await view('toShip')).toEqual(['ABC-1', 'SHIP-LATE', 'SHIP-OK', 'OLD-1', 'abc-2'])
    expect(await view('late')).toEqual(['ABC-1', 'SHIP-LATE'])
    expect(await view('shipped')).toEqual(['SHIP-DONE'])
  })
})
