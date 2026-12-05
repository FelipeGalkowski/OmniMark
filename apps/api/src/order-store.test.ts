import { expect, it, vi } from 'vitest'
import { emptyOperations, saveOrders, stableJson } from './order-store.js'

const order = (id: string, status = 'paid') => ({ id, status, date: '2026-12-01T10:00:00.000Z', shipping: 10, shippingKnown: true,
  items: [{ name: 'Produto', qty: 1, unitPrice: 50, sku: 'SKU', listingId: 'MLB1', saleFee: null }], operations: emptyOperations('paid'), financials: { productsTotal: 50 } })
function tx(stored: { externalId: string; snapshot: unknown }[]) {
  return { order: { findMany: vi.fn(async () => stored), upsert: vi.fn(async () => ({ id: 'saved' })) }, orderItem: { deleteMany: vi.fn(), createMany: vi.fn() } } as any
}

it('compares snapshots regardless of key order and ignores undefined keys', () => {
  expect(stableJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(stableJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }))
  expect(stableJson({ a: 1 })).not.toBe(stableJson({ a: 2 }))
})
it('writes only new or changed orders and keeps unknown values as null', async () => {
  const unchanged = order('1'), changed = order('2')
  // Stored as JSONB would return it: same content, different key order.
  const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(unchanged).reverse())))
  const db = tx([{ externalId: '1', snapshot: reordered }, { externalId: '2', snapshot: order('2', 'pending') }])
  expect(await saveOrders(db, 'account', [unchanged, changed, order('3')], o => o.financials.productsTotal + o.shipping)).toBe(2)
  expect(db.order.upsert.mock.calls.map(([args]: any[]) => args.where.accountId_externalId.externalId)).toEqual(['2', '3'])
  expect(db.order.upsert.mock.calls[0][0].update).toMatchObject({ grossAmount: 60, buyerShipping: 10, shipBy: null, marketplaceFee: null })
  expect(db.order.findMany.mock.calls[0][0].where).toEqual({ accountId: 'account', externalId: { in: ['1', '2', '3'] } })
})
