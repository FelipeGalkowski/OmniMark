import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mercadoLivreSimulator, SIMULATED_SELLER_ID } from './mercadolivre-simulator.js'
import { syncAccount } from './order-sync.js'
import { runMercadoLivre } from './sync-adapters.js'
import { createSimulatedMercadoLivreAccount } from './mercadolivre-simulated-account.js'
import { vault } from './mercadolivre.js'

const key = 'ef'.repeat(32), now = Date.UTC(2026, 10, 29, 21, 0, 0)
function database(environment: 'SANDBOX' | 'PRODUCTION' = 'SANDBOX', incremental = false) {
  const account: any = { id: 'account', marketplace: 'MERCADO_LIVRE', environment, externalId: SIMULATED_SELLER_ID, syncLock: 'lease',
    lastFullSyncAt: incremental ? new Date(now - 3600_000) : null, syncTo: incremental ? new Date(now - 3600_000) : null,
    credentials: { tokenCipher: vault(key).seal(JSON.stringify({ accessToken: 'simulado', refreshToken: 'simulado' })), expiresAt: new Date('2099-01-01') } }
  const db: any = {
    marketplaceAccount: { findUniqueOrThrow: vi.fn(async () => account), updateMany: vi.fn(async () => ({ count: 1 })) },
    marketplaceCredential: { updateMany: vi.fn(async () => ({ count: 1 })) },
    order: { upsert: vi.fn(async () => ({ id: 'saved' })), findMany: vi.fn(async () => []) }, orderItem: { deleteMany: vi.fn(), createMany: vi.fn() },
  }
  db.$transaction = vi.fn(async (fn: any) => fn(db))
  return db
}
const snapshots = (db: any) => db.order.upsert.mock.calls.map(([call]: any) => call.create.snapshot)
beforeEach(() => { vi.stubEnv('TOKEN_ENCRYPTION_KEY', key); vi.stubEnv('WEB_ORIGIN', 'https://teste.omnimark.tech'); vi.useFakeTimers({ now, toFake: ['Date'] }) })
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

it('feeds the real Mercado Livre import a full, varied and consistent history', async () => {
  const db = database()
  const result = await syncAccount(db, 'account', mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now), { lease: 'lease' })
  expect(result.orders).toBeGreaterThan(300)
  expect(result.incomplete).toBe(0)
  const orders = snapshots(db)
  const statuses = new Set(orders.map((order: any) => order.status))
  for (const status of ['paid', 'shipped', 'delivered', 'cancelled']) expect(statuses).toContain(status)
  expect(orders.some((order: any) => order.financials.returns.length > 0)).toBe(true)
  expect(orders.some((order: any) => order.financials.refunds.length > 0)).toBe(true)
  expect(orders.every((order: any) => Date.parse(order.date) <= now && order.marketplace === 'mercadolivre')).toBe(true)
  expect(new Set(orders.map((order: any) => order.date.slice(0, 10))).size).toBeGreaterThan(100)
})
it('returns the same history on every sync and adds new orders only as time passes', async () => {
  const first = database(), again = database(), later = database()
  await syncAccount(first, 'account', mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now), { lease: 'lease' })
  await syncAccount(again, 'account', mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now), { lease: 'lease' })
  expect(snapshots(again)).toEqual(snapshots(first))
  vi.setSystemTime(now + 6 * 3600_000)
  await syncAccount(later, 'account', mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now + 6 * 3600_000), { lease: 'lease' })
  const ids = new Set(snapshots(first).map((order: any) => order.id))
  expect(snapshots(later).filter((order: any) => !ids.has(order.id)).length).toBeGreaterThan(0)
})
it('reuses settled history on the next full reconciliation, records shipping dates and rewrites nothing unchanged', async () => {
  const first = database(), firstFetch = vi.fn(mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now))
  const firstRun = await syncAccount(first, 'account', firstFetch, { lease: 'lease' })
  const stored = snapshots(first)
  expect(stored.filter((order: any) => order.status === 'shipped' || order.status === 'delivered').every((order: any) => order.operations.shippedAt)).toBe(true)
  expect(stored.some((order: any) => order.status === 'paid' && order.operations.shipBy)).toBe(true)
  const second = database()
  second.order.findMany.mockImplementation(async (args: any) => stored.filter((order: any) => args.where.externalId.in.includes(order.id)).map((order: any) => ({ externalId: order.id, snapshot: JSON.parse(JSON.stringify(order)) })))
  const fetch = vi.fn(mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now))
  const secondRun = await syncAccount(second, 'account', fetch, { lease: 'lease' }) as any
  expect(secondRun.orders).toBe(firstRun.orders)
  const settled = stored.filter((order: any) => Date.parse(order.date) < now - 60 * 86400_000 && order.shippingKnown !== false && order.financials.returnsKnown
    && order.financials.returns.every((item: any) => ['completed', 'cancelled'].includes(item.status))
    && (!order.operations.shipmentId || ['delivered', 'not_delivered', 'cancelled'].includes(order.operations.shipmentStatus)))
  expect(settled.length).toBeGreaterThan(firstRun.orders * 0.4)
  expect(secondRun.reused).toBe(settled.length)
  expect(secondRun.written).toBe(0)
  // Reused orders skip their shipment, cost, linked-order, deadline, history and claim calls.
  expect(fetch.mock.calls.length).toBeLessThan(firstFetch.mock.calls.length * 0.6)
})
it('answers incremental syncs with only recently updated orders', async () => {
  const db = database('SANDBOX', true)
  const result = await syncAccount(db, 'account', mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now), { lease: 'lease' })
  expect(result.orders).toBeGreaterThan(0)
  expect(result.orders).toBeLessThan(40)
})
it('rejects searches for another seller like the real API', async () => {
  const response = await mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now)('https://api.mercadolibre.com/orders/search?seller=123')
  expect(response.status).toBe(403)
})
it('uses the simulator only for SANDBOX accounts on stage and keeps real accounts on the real API', async () => {
  const real = vi.fn(async () => new Response(JSON.stringify({ results: [], paging: { total: 0 } })))
  await runMercadoLivre(database('PRODUCTION'), 'account', real as any, { lease: 'lease' })
  expect(real).toHaveBeenCalled()
  const untouched = vi.fn()
  expect((await runMercadoLivre(database('SANDBOX'), 'account', untouched as any, { lease: 'lease' })).orders).toBeGreaterThan(300)
  expect(untouched).not.toHaveBeenCalled()
  vi.stubEnv('WEB_ORIGIN', 'https://omnimark.tech')
  await expect(runMercadoLivre(database('SANDBOX'), 'account', untouched as any, { lease: 'lease' })).rejects.toThrow('stage')
})
it('creates the simulated account in the company of the given real account, once, and only on stage', async () => {
  const db: any = { marketplaceAccount: { findMany: vi.fn(async () => [{ companyId: 'company' }]), findUnique: vi.fn(async () => null), create: vi.fn(async () => ({})) } }
  expect(await createSimulatedMercadoLivreAccount(db, 'GALKOWSKIFE')).toMatchObject({ state: 'created' })
  expect(db.marketplaceAccount.create.mock.calls[0][0].data).toMatchObject({ companyId: 'company', environment: 'SANDBOX', externalId: SIMULATED_SELLER_ID, status: 'CONNECTED' })
  db.marketplaceAccount.findUnique.mockResolvedValueOnce({ companyId: 'company' })
  expect(await createSimulatedMercadoLivreAccount(db, 'GALKOWSKIFE')).toMatchObject({ state: 'already_exists' })
  vi.stubEnv('WEB_ORIGIN', 'https://omnimark.tech')
  await expect(createSimulatedMercadoLivreAccount(db, 'GALKOWSKIFE')).rejects.toThrow('stage')
  expect(db.marketplaceAccount.create).toHaveBeenCalledOnce()
})
