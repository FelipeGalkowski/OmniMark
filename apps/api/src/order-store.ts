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

type Tx = Pick<Prisma.TransactionClient, 'order' | 'orderItem'>
export async function saveOrder(tx: Tx, accountId: string, order: StoredOrder & { id: string }, grossAmount: number | null) {
  const data = orderColumns(order, grossAmount)
  const saved = await tx.order.upsert({ where: { accountId_externalId: { accountId, externalId: order.id } }, create: { accountId, externalId: order.id, ...data }, update: data })
  await tx.orderItem.deleteMany({ where: { orderId: saved.id } })
  await tx.orderItem.createMany({ data: itemRows(saved.id, order.items) })
}
