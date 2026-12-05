import type { Prisma } from '@prisma/client'

// Operational data read from the marketplace. null always means "not provided or not read", never zero.
export type OrderOperations = {
  marketplaceStatus: string | null
  shipmentId: string | null
  shipmentStatus: string | null
  shipmentSubstatus: string | null
  logisticType: string | null
  carrier: string | null
  shipBy: string | null
  shippedAt: string | null
  sellerShippingCost: number | null
  marketplaceFee: number | null
  marketplaceShippingShare: number | null
}
export type StoredItem = { name: string; qty: number; unitPrice: number | null; sku?: string | null; listingId?: string | null; saleFee?: number | null }
type StoredOrder = { status: string; date: string; shipping: number; shippingKnown?: boolean; items: StoredItem[]; operations: OrderOperations }

export function emptyOperations(marketplaceStatus: string | null = null): OrderOperations {
  return { marketplaceStatus, shipmentId: null, shipmentStatus: null, shipmentSubstatus: null, logisticType: null, carrier: null,
    shipBy: null, shippedAt: null, sellerShippingCost: null, marketplaceFee: null, marketplaceShippingShare: null }
}

export function orderColumns(order: StoredOrder, grossAmount: number | null) {
  const o = order.operations
  return {
    status: order.status, currency: 'BRL', orderedAt: new Date(order.date), grossAmount, snapshot: order as unknown as Prisma.InputJsonValue,
    marketplaceStatus: o.marketplaceStatus, shipmentId: o.shipmentId, shipmentStatus: o.shipmentStatus, shipmentSubstatus: o.shipmentSubstatus,
    logisticType: o.logisticType, carrier: o.carrier, marketplaceShippingShare: o.marketplaceShippingShare, shipBy: o.shipBy ? new Date(o.shipBy) : null, shippedAt: o.shippedAt ? new Date(o.shippedAt) : null,
    buyerShipping: order.shippingKnown === false ? null : order.shipping,
    sellerShippingCost: o.sellerShippingCost, marketplaceFee: o.marketplaceFee,
  }
}

export function itemRows(orderId: string, items: StoredItem[]) {
  return items.map(item => ({ orderId, title: item.name, quantity: item.qty, unitPrice: item.unitPrice,
    externalSku: item.sku ?? null, listingId: item.listingId ?? null, saleFee: item.saleFee ?? null }))
}

// JSONB does not keep key order: compare snapshots with keys sorted.
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => (value as any)[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as any)[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

type Reader = { order: { findMany(args: any): Promise<{ externalId: string; snapshot: unknown }[]> } }
export async function storedSnapshots(db: Reader, accountId: string, externalIds: string[]) {
  const stored = new Map<string, unknown>()
  for (let offset = 0; offset < externalIds.length; offset += 5000) {
    const rows = await db.order.findMany({ where: { accountId, externalId: { in: externalIds.slice(offset, offset + 5000) } }, select: { externalId: true, snapshot: true } })
    for (const row of rows) stored.set(row.externalId, row.snapshot)
  }
  return stored
}

type Tx = Pick<Prisma.TransactionClient, 'order' | 'orderItem'>
async function writeOrder(tx: Tx, accountId: string, order: StoredOrder & { id: string }, grossAmount: number | null) {
  const data = orderColumns(order, grossAmount)
  const saved = await tx.order.upsert({ where: { accountId_externalId: { accountId, externalId: order.id } }, create: { accountId, externalId: order.id, ...data }, update: data })
  await tx.orderItem.deleteMany({ where: { orderId: saved.id } })
  await tx.orderItem.createMany({ data: itemRows(saved.id, order.items) })
}

// Every column derives from the snapshot, so an identical snapshot means nothing to write.
// `known` holds snapshots the caller already read, so they are not read again.
export async function saveOrders<T extends StoredOrder & { id: string }>(tx: Tx & Reader, accountId: string, orders: T[], grossAmount: (order: T) => number | null, known = new Map<string, unknown>()) {
  const stored = new Map(known)
  for (const [id, snapshot] of await storedSnapshots(tx, accountId, orders.map(order => order.id).filter(id => !known.has(id)))) stored.set(id, snapshot)
  let written = 0
  for (const order of orders) {
    if (stored.has(order.id) && stableJson(stored.get(order.id)) === stableJson(order)) continue
    await writeOrder(tx, accountId, order, grossAmount(order)); written++
  }
  return written
}
