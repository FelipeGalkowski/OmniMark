import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { PrismaClient, Prisma } from '@prisma/client'
import { z } from 'zod'
import { vault } from './mercadolivre.js'
import type { SyncExecution } from './sync-contract.js'
import { activeMarketplaceAccounts } from './magalu-environment.js'
import { emptyOperations, saveOrders, storedSnapshots, type OrderOperations } from './order-store.js'

const identifier = z.union([z.number().int().nonnegative().safe(), z.string().regex(/^\d+$/)]).transform(String)
const money = z.number().finite().nonnegative()
const orderSchema = z.object({
  id: identifier, seller: z.object({ id: identifier }), currency_id: z.literal('BRL'),
  date_created: z.string().datetime({ offset: true }), last_updated: z.string().max(64).nullish().catch(null), status: z.string(), total_amount: money,
  order_items: z.array(z.object({
    item: z.object({ title: z.string(), id: z.string().max(64).nullish().catch(null), seller_sku: z.string().max(256).nullish().catch(null) }),
    quantity: z.number().int().positive(), unit_price: money, sale_fee: money.nullish().catch(null),
  })).min(1),
  payments: z.array(z.object({ id: identifier, status: z.string(), date_approved: z.string().nullable().optional(), transaction_amount_refunded: money.nullable().optional(), date_last_modified: z.string().optional() })),
  shipping: z.object({ id: identifier.nullable() }).nullable().optional(),
  tags: z.array(z.string()).optional(),
})
type RemoteOrder = z.infer<typeof orderSchema>
type OrderReturn = { id: string; status: 'requested' | 'in_progress' | 'completed' | 'cancelled' }
export class SyncError extends Error {
  constructor(public code: number, message: string, public reconnect = false, public diagnostic?: { reference: string; operation: string; providerStatus: number; detail: string }, public retryAfterMs = 0) { super(message) }
}

export function providerFailureDetail(payload: unknown, secrets: string[]): string {
  const body = z.object({ error: z.unknown().optional(), message: z.unknown().optional(), cause: z.unknown().optional() }).safeParse(payload)
  if (!body.success) return 'Resposta sem detalhe de erro legível.'
  const fields: string[] = []
  const collect = (value: unknown) => { if (typeof value === 'string') fields.push(value) }
  collect(body.data.error); collect(body.data.message)
  if (Array.isArray(body.data.cause)) for (const cause of body.data.cause.slice(0, 3)) {
    if (typeof cause === 'string') collect(cause)
    else if (cause && typeof cause === 'object') { collect(cause.code); collect(cause.message) }
  }
  let detail = fields.join(' | ')
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) detail = detail.split(secret).join('[redacted]')
  return detail
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:APP_USR|TEST)-[^\s,;"']+/g, '[token]')
    .replace(/\b\d{6,}\b/g, '[id]')
    .replace(/[\r\n\t]/g, ' ').slice(0, 600) || 'Resposta sem detalhe de erro legível.'
}

export type ShipmentInfo = { status?: string; substatus?: string | null; logisticType?: string | null; shipBy?: string | null; shippedAt?: string | null; sellerCost?: number | null }
export function normalizeOrder(raw: unknown, sellerId: string, shipping: number | null, shipment: ShipmentInfo = {}) {
  const order = orderSchema.parse(raw)
  if (order.seller.id !== sellerId) throw new SyncError(502, 'A API retornou um pedido de outro vendedor.')
  const shipmentStatus = shipment.status
  const payments = [...new Map(order.payments.map(p => [p.id, p])).values()]
  const approved = payments.filter(p => !!p.date_approved || ['approved', 'refunded', 'charged_back'].includes(p.status))
  const paymentConfirmed = approved.length > 0
  const refundsKnown = approved.every(p => p.transaction_amount_refunded !== undefined && p.transaction_amount_refunded !== null && p.status !== 'charged_back')
  const status = orderStatus(order.status === 'cancelled', shipmentStatus, paymentConfirmed)
  return {
    id: order.id, marketplace: 'mercadolivre', date: order.date_created, status, sourceUpdatedAt: order.last_updated ?? null,
    items: order.order_items.map(i => ({ name: i.item.title, qty: i.quantity, unitPrice: i.unit_price, sku: i.item.seller_sku ?? null, listingId: i.item.id ?? null, saleFee: i.sale_fee ?? null })),
    shipping: shipping ?? 0,
    shippingKnown: shipping !== null,
    operations: {
      ...emptyOperations(order.status),
      shipmentId: order.shipping?.id ?? null, shipmentStatus: shipmentStatus ?? null, shipmentSubstatus: shipment.substatus ?? null,
      logisticType: shipment.logisticType ?? null, shipBy: shipment.shipBy ?? null, shippedAt: shipment.shippedAt ?? null, sellerShippingCost: shipment.sellerCost ?? null,
    } satisfies OrderOperations,
    financials: {
      paymentConfirmed, discount: 0, productsTotal: order.total_amount,
      refundsKnown, returnsKnown: false,
      refunds: approved.filter(p => (p.transaction_amount_refunded ?? 0) > 0).map(p => ({ id: `payment-${p.id}`, amount: p.transaction_amount_refunded!, status: 'confirmed', date: p.date_last_modified ?? order.date_created })),
      returns: [] as OrderReturn[],
    },
  }
}

// GET /shipments/{id} (x-format-new) and /costs, as documented in "Gerenciamento de envios".
const shipmentSchema = z.object({ status: z.string(), substatus: z.string().max(64).nullish().catch(null), logistic: z.object({ type: z.string().max(64).nullish() }).nullish().catch(null) })
const costsSchema = z.object({ receiver: z.object({ cost: money }), senders: z.array(z.object({ user_id: identifier, cost: money })).optional().catch(undefined) })
const AWAITING_DISPATCH = new Set(['pending', 'handling', 'ready_to_ship'])
// The dispatch deadline lives in /shipments/{id}/sla (estimated_handling_limit was deprecated in May 2025).
// The docs say not to query it for cancelled or Fulfillment shipments; failures leave the deadline unknown.
export async function readShipBy(get: (path: string) => Promise<unknown>, shipmentId: string, status: string, logisticType: string | null) {
  if (!AWAITING_DISPATCH.has(status) || logisticType === 'fulfillment') return null
  try {
    return z.object({ expected_date: z.string().datetime({ offset: true }) }).parse(await get(`/shipments/${shipmentId}/sla`)).expected_date
  } catch (error) {
    if (error instanceof SyncError && error.reconnect) throw error
    return null
  }
}

// The seller has handed the package over: shipped onwards, or picked up / dropped off while still ready_to_ship
// (the docs' cross docking tracking table shows "A caminho" as ready_to_ship + picked_up).
const HANDED_OVER = new Set(['picked_up', 'dropped_off'])
const dispatched = (status: string, substatus?: string | null) => ['shipped', 'delivered', 'not_delivered'].includes(status) || HANDED_OVER.has(substatus ?? '')
// /shipments/{id}/history lists status/substatus changes with dates; the earliest hand-over is the shipping date.
export async function readShippedAt(get: (path: string) => Promise<unknown>, shipmentId: string) {
  try {
    const history = z.array(z.object({ status: z.string(), substatus: z.string().nullish(), date: z.string().datetime({ offset: true }) })).parse(await get(`/shipments/${shipmentId}/history`))
    const dates = history.filter(entry => dispatched(entry.status, entry.substatus)).map(entry => Date.parse(entry.date))
    return dates.length ? new Date(Math.min(...dates)).toISOString() : null
  } catch (error) {
    if (error instanceof SyncError && error.reconnect) throw error
    return null
  }
}

type ShipmentState = ShipmentInfo & { status: string }
// Reads what changes along the shipment's life. Costs and linked orders are read separately, once per refresh of the order.
async function readShipmentState(get: (path: string) => Promise<unknown>, shipmentId: string, knownShippedAt?: string | null): Promise<ShipmentState> {
  const detail = shipmentSchema.parse(await get(`/shipments/${shipmentId}`))
  const logisticType = detail.logistic?.type ?? null
  return {
    status: detail.status, substatus: detail.substatus ?? null, logisticType,
    shipBy: await readShipBy(get, shipmentId, detail.status, logisticType),
    shippedAt: knownShippedAt ?? (dispatched(detail.status, detail.substatus) ? await readShippedAt(get, shipmentId) : null),
  }
}

const orderStatus = (cancelled: boolean, shipmentStatus: string | null | undefined, paymentConfirmed: boolean) =>
  cancelled ? 'cancelled' : shipmentStatus === 'delivered' ? 'delivered' : ['shipped', 'out_for_delivery'].includes(shipmentStatus ?? '') ? 'shipped' : paymentConfirmed ? 'paid' : 'pending'

// Previously stored snapshot, read loosely: anything unexpected means "refresh from the API".
const storedSchema = z.object({
  id: z.string(), status: z.string(), date: z.string(), items: z.array(z.any()), shipping: z.number(), shippingKnown: z.boolean().optional(),
  sourceUpdatedAt: z.string().nullish(),
  operations: z.object({ shipmentId: z.string().nullish(), shipmentStatus: z.string().nullish(), shipmentSubstatus: z.string().nullish(), logisticType: z.string().nullish(),
    shipBy: z.string().nullish(), shippedAt: z.string().nullish(), sellerShippingCost: z.number().nullish() }).passthrough(),
  financials: z.object({ paymentConfirmed: z.boolean(), productsTotal: z.number(), returnsKnown: z.boolean().optional(),
    returns: z.array(z.object({ id: z.string(), status: z.enum(['requested', 'in_progress', 'completed', 'cancelled']) })) }).passthrough(),
}).passthrough()
type StoredMlOrder = z.infer<typeof storedSchema>
const parseStored = (value: unknown) => { const parsed = storedSchema.safeParse(value); return parsed.success ? parsed.data : undefined }

const FINAL_SHIPMENT = new Set(['delivered', 'not_delivered', 'cancelled'])
const OPEN_SHIPMENT = ['pending', 'handling', 'ready_to_ship', 'shipped']
export const SETTLED_AFTER_DAYS = 60
const OPEN_REFRESH_LIMIT = 100
// A stored order is reused on full reconciliations when the API reports no change, its shipment and returns
// are final and complete, and it is older than the window in which returns usually open.
export function reusable(stored: StoredMlOrder | undefined, lastUpdated: string | null | undefined, now: number): boolean {
  if (!stored || !lastUpdated || stored.sourceUpdatedAt !== lastUpdated) return false
  if (stored.shippingKnown === false || stored.financials.returnsKnown !== true) return false
  if (!stored.financials.returns.every(item => item.status === 'completed' || item.status === 'cancelled')) return false
  if (stored.operations.shipmentId && !FINAL_SHIPMENT.has(stored.operations.shipmentStatus ?? '')) return false
  return Date.parse(stored.date) < now - SETTLED_AFTER_DAYS * 86400_000
}
const storedShipment = (stored: StoredMlOrder): ShipmentInfo => ({ status: stored.operations.shipmentStatus ?? undefined, substatus: stored.operations.shipmentSubstatus,
  logisticType: stored.operations.logisticType, shipBy: stored.operations.shipBy, shippedAt: stored.operations.shippedAt, sellerCost: stored.operations.sellerShippingCost })
// Applies a new shipment state to a stored order without re-reading the order itself.
export function withShipment(stored: StoredMlOrder, state: ShipmentState) {
  return { ...stored, status: orderStatus(stored.status === 'cancelled', state.status, stored.financials.paymentConfirmed),
    operations: { ...emptyOperations(), ...(stored.operations as Partial<OrderOperations>), shipmentStatus: state.status, shipmentSubstatus: state.substatus ?? null,
      logisticType: state.logisticType ?? null, shipBy: state.shipBy ?? null, shippedAt: state.shippedAt ?? null } as OrderOperations }
}

export async function readReturns(get: (path: string) => Promise<unknown>, orderId: string, sellerId: string): Promise<OrderReturn[]> {
  const claims = new Set<string>()
  const returns = new Map<string, OrderReturn>()
  let offset = 0
  let expected: number | undefined
  while (true) {
    if (offset + 30 >= 10000) throw new Error('Limite de reclamações excedido.')
    const params = new URLSearchParams({ order_id: orderId, limit: '30', offset: String(offset) })
    const page = z.object({ paging: z.object({ total: z.number().int().nonnegative() }), data: z.array(z.object({
      id: identifier, type: z.string(), related_entities: z.array(z.string()),
      players: z.array(z.object({ type: z.string(), user_id: identifier })),
    })) }).parse(await get(`/post-purchase/v1/claims/search?${params}`))
    if (expected !== undefined && expected !== page.paging.total) throw new Error('Reclamações alteradas durante a consulta.')
    expected = page.paging.total
    for (const claim of page.data) {
      if (claims.has(claim.id) || !claim.players.some(player => player.type === 'seller' && player.user_id === sellerId)) throw new Error('Reclamação inconsistente.')
      claims.add(claim.id)
      if (!claim.related_entities.includes('return') && claim.type !== 'return') continue
      const result = z.object({ id: identifier, status: z.string() }).parse(await get(`/post-purchase/v2/claims/${claim.id}/returns`))
      const statuses: Record<string, OrderReturn['status']> = {
        pending: 'requested', label_generated: 'requested', scheduled: 'requested',
        shipped: 'in_progress', pending_delivered: 'in_progress', not_delivered: 'in_progress',
        pending_cancel: 'in_progress', pending_expiration: 'in_progress', return_to_buyer: 'in_progress',
        delivered: 'completed', cancelled: 'cancelled', expired: 'cancelled',
      }
      if (!statuses[result.status]) throw new Error('Situação de devolução ainda não reconhecida.')
      returns.set(result.id, { id: result.id, status: statuses[result.status] })
    }
    offset += page.data.length
    if (offset >= expected) break
    if (!page.data.length) throw new Error('Consulta incompleta de reclamações.')
  }
  if (claims.size !== expected) throw new Error('Consulta inconsistente de reclamações.')
  return [...returns.values()]
}

export async function readAllOrders(get: (path: string) => Promise<unknown>, sellerId: string, from: Date, to: Date, dateField: 'date_created' | 'date_last_updated' = 'date_created') {
  const records = new Map<string, RemoteOrder>()
  // Seller search omits cancellations by default. Fetch them separately rather
  // than treating every returned order state as a supported search filter.
  for (const status of [null, 'cancelled']) {
    const seen = new Set<string>()
    let offset = 0
    let expected: number | null = null
    while (true) {
      const params = new URLSearchParams({ seller: sellerId, [`order.${dateField}.from`]: from.toISOString().replace('Z', '-00:00'), [`order.${dateField}.to`]: to.toISOString().replace('Z', '-00:00'), sort: 'date_desc', limit: '50', offset: String(offset) })
      if (status) params.set('order.status', status)
      const page = z.object({ results: z.array(z.unknown()), paging: z.object({ total: z.number().int().nonnegative() }) }).parse(await get(`/orders/search?${params}`))
      if (expected !== null && expected !== page.paging.total) throw new SyncError(409, 'Os pedidos mudaram durante a consulta. Sincronize novamente.')
      expected = page.paging.total
      if (expected > 10000) throw new SyncError(422, 'O volume excede o limite desta sincronização. É necessário importar por intervalos menores.')
      for (const raw of page.results) {
        const order = orderSchema.parse(raw)
        if (order.seller.id !== sellerId) throw new SyncError(502, 'Pedido incompatível com a conta consultada.')
        seen.add(order.id)
        records.set(order.id, order)
      }
      if (records.size > 10000) throw new SyncError(422, 'O volume excede o limite desta sincronização. É necessário importar por intervalos menores.')
      offset += page.results.length
      if (offset >= expected) break
      if (!page.results.length) throw new SyncError(502, 'A API interrompeu a paginação. Nenhum resultado parcial foi publicado.')
    }
    if (seen.size !== expected) throw new SyncError(409, 'Paginação inconsistente. Sincronize novamente.')
  }
  return [...records.values()]
}

export async function syncAccount(db: PrismaClient, accountId: string, request: typeof fetch = fetch, execution?: SyncExecution) {
  const lock = execution?.lease ?? randomUUID()
  if (!execution) {
    const acquired = await db.marketplaceAccount.updateMany({ where: { id: accountId, marketplace: 'MERCADO_LIVRE', OR: [{ syncLockUntil: null }, { syncLockUntil: { lt: new Date() } }] }, data: { syncLock: lock, syncLockUntil: new Date(Date.now() + 15 * 60_000) } })
    if (!acquired.count) throw new SyncError(409, 'Já existe uma sincronização em andamento para esta conta.')
  }
  const deadline = Date.now() + 10 * 60_000
  try {
    const account = await db.marketplaceAccount.findUniqueOrThrow({ where: { id: accountId }, include: { credentials: true } })
    if (execution && account.syncLock !== lock) throw new SyncError(409, 'A sincronização perdeu sua reserva.')
    if (!account.credentials) throw new SyncError(409, 'Reconecte a conta ao Mercado Livre.', true)
    const crypt = vault(process.env.TOKEN_ENCRYPTION_KEY ?? '')
    let tokens = z.object({ accessToken: z.string(), refreshToken: z.string() }).parse(JSON.parse(crypt.open(account.credentials.tokenCipher)))
    let credentialCipher = account.credentials.tokenCipher
    async function refresh() {
      if (!process.env.ML_CLIENT_ID || !process.env.SECRET_KEY_ML) throw new SyncError(503, 'Credenciais da aplicação não configuradas no servidor.')
      const response = await request('https://api.mercadolibre.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: process.env.ML_CLIENT_ID, client_secret: process.env.SECRET_KEY_ML, refresh_token: tokens.refreshToken }), signal: AbortSignal.timeout(20000) })
      if (!response.ok) {
        const failure = await response.json().catch(() => ({})) as { error?: string }
        const expired = failure.error === 'invalid_grant' || response.status === 401
        throw new SyncError(expired ? 409 : 502, expired ? 'A autorização expirou ou foi revogada. Reconecte a conta.' : 'O Mercado Livre não permitiu renovar a autorização. Tente novamente.', expired)
      }
      const result = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive(), user_id: identifier }).parse(await response.json())
      if (result.user_id !== account.externalId) throw new SyncError(502, 'A identidade da autorização não corresponde à conta.')
      tokens = { accessToken: result.access_token, refreshToken: result.refresh_token }
      const cipher = crypt.seal(JSON.stringify(tokens))
      const saved = await db.marketplaceCredential.updateMany({ where: { accountId, tokenCipher: credentialCipher, ...(execution ? { account: { syncLock: lock } } : {}) }, data: { tokenCipher: cipher, expiresAt: new Date(Date.now() + result.expires_in * 1000) } })
      if (!saved.count) throw new SyncError(409, 'A autorização foi alterada durante a sincronização. Tente novamente.')
      credentialCipher = cipher
    }
    // Renew ahead of the 5-minute sync interval so stage utilities never find an expired token between runs.
    if (account.credentials.expiresAt.getTime() <= Date.now() + 7 * 60_000) await refresh()
    async function get(path: string): Promise<unknown> {
      let refreshed = false
      for (let attempt = 0; attempt < 3; attempt++) {
        if (Date.now() > deadline) throw new SyncError(504, 'A sincronização excedeu o tempo limite. Tente novamente.')
        const headers: Record<string, string> = { Authorization: `Bearer ${tokens.accessToken}` }
        if (path.startsWith('/shipments/')) headers['x-format-new'] = 'true'
        if (/^\/shipments\/\d+\/orders$/.test(path)) headers['X-New-Domain'] = 'true'
        const response = await request(`https://api.mercadolibre.com${path}`, { headers, signal: AbortSignal.timeout(20000) })
        if (response.status === 401 && !refreshed) { await refresh(); refreshed = true; continue }
        if (response.status === 429) {
          const value = response.headers.get('retry-after') ?? ''
          const retryMs = /^\d+$/.test(value) ? Number(value) * 1000 : Math.max(0, Date.parse(value) - Date.now()) || 0
          throw new SyncError(429, 'O Mercado Livre limitou as consultas. A atualização será repetida automaticamente.', false, undefined, retryMs)
        }
        if (response.status >= 500 && attempt < 2) { await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1))); continue }
        if (!response.ok) {
          if (response.status === 400 && path.startsWith('/orders/search?')) {
            const failure = await response.json().catch(() => null)
            // Classify errors without returning provider payloads, IDs or credentials.
            const description = JSON.stringify(failure ?? {}).toLowerCase()
            const field = /date|fecha/.test(description) ? 'período' : /sort/.test(description) ? 'ordenação' : /status/.test(String(failure?.message ?? '').toLowerCase()) ? 'situação do pedido' : /seller|caller/.test(description) ? 'identificação do vendedor' : /offset|limit/.test(description) ? 'paginação' : null
            const reference = randomUUID()
            const diagnostic = { reference, operation: 'orders.search', providerStatus: response.status, detail: providerFailureDetail(failure, [tokens.accessToken, tokens.refreshToken, process.env.SECRET_KEY_ML ?? '', process.env.TOKEN_ENCRYPTION_KEY ?? '']) }
            throw new SyncError(502, `O Mercado Livre rejeitou a consulta de pedidos (HTTP 400)${field ? `: parâmetro de ${field} inválido` : ''}. Referência: ${reference}.`, false, diagnostic)
          }
          throw new SyncError(response.status === 401 ? 409 : 502, response.status === 403 ? 'O Mercado Livre recusou acesso aos pedidos ou envios. Revise as permissões da aplicação.' : `Consulta ao Mercado Livre falhou (HTTP ${response.status}). Tente novamente.`, response.status === 401)
        }
        return response.json()
      }
      throw new SyncError(502, 'Não foi possível concluir a consulta ao Mercado Livre.')
    }
    const to = new Date()
    const historyStart = new Date(to)
    historyStart.setUTCFullYear(historyStart.getUTCFullYear() - 1)
    // Daily reconciliation catches shipping/return changes that may not update the order timestamp.
    const fullSync = !account.lastFullSyncAt || !account.syncTo || Date.now() - account.lastFullSyncAt.getTime() >= 86400_000
    const from = fullSync ? historyStart : new Date(Math.max(historyStart.getTime(), account.syncTo!.getTime() - 15 * 60_000))
    const remote = await readAllOrders(get, account.externalId, from, to, fullSync ? 'date_created' : 'date_last_updated')
    const now = Date.now()
    const stored = await storedSnapshots(db, accountId, remote.map(order => order.id))
    const shipmentCache = new Map<string, { cost: number | null; sellerCost: number | null; info: ShipmentInfo; orderIds: string[] }>()
    const normalized: { id: string; status: string; date: string; shipping: number; shippingKnown?: boolean; items: any[]; operations: OrderOperations; financials: { productsTotal: number } }[] = []
    let incomplete = 0, reused = 0
    for (const order of remote) {
      const before = parseStored(stored.get(order.id))
      // Settled orders reported unchanged keep their stored shipment and returns: no extra calls per order.
      if (before && reusable(before, order.last_updated, now)) {
        const snapshot = normalizeOrder(order, account.externalId, before.shippingKnown === false ? null : before.shipping, storedShipment(before))
        snapshot.financials.returns = before.financials.returns; snapshot.financials.returnsKnown = true
        if (!snapshot.financials.refundsKnown) incomplete++
        normalized.push(snapshot); reused++
        continue
      }
      let shipping: number | null = null
      let shipment: ShipmentInfo = {}
      const shipmentId = order.shipping?.id
      if (shipmentId) {
        if (!shipmentCache.has(shipmentId)) {
          try {
            const state = await readShipmentState(get, shipmentId, before?.operations.shipmentId === shipmentId ? before.operations.shippedAt : null)
            const costs = costsSchema.parse(await get(`/shipments/${shipmentId}/costs`))
            const linked = z.array(z.object({ order_id: identifier })).parse(await get(`/shipments/${shipmentId}/orders`))
            shipmentCache.set(shipmentId, {
              cost: costs.receiver.cost, sellerCost: costs.senders?.find(sender => sender.user_id === account.externalId)?.cost ?? null,
              info: state, orderIds: [...new Set(linked.map(i => i.order_id))],
            })
          } catch (error) {
            if (error instanceof SyncError && error.reconnect) throw error
            shipmentCache.set(shipmentId, { cost: null, sellerCost: null, info: {}, orderIds: [] })
          }
        }
        const cached = shipmentCache.get(shipmentId)!
        // A shared shipment requires reconciliation; do not charge its full cost to every order.
        const exclusive = cached.orderIds.length === 1 && cached.orderIds[0] === order.id
        if (cached.cost === 0 || exclusive) shipping = cached.cost
        shipment = { ...cached.info, sellerCost: cached.sellerCost === 0 || exclusive ? cached.sellerCost : null }
      } else if (order.tags?.includes('no_shipping') || order.status === 'cancelled') shipping = 0
      const snapshot = normalizeOrder(order, account.externalId, shipping, shipment)
      try {
        snapshot.financials.returns = await readReturns(get, order.id, account.externalId)
        snapshot.financials.returnsKnown = true
      } catch (error) {
        if (error instanceof SyncError && error.reconnect) throw error
      }
      if (!snapshot.shippingKnown || !snapshot.financials.refundsKnown || !snapshot.financials.returnsKnown) incomplete++
      normalized.push(snapshot)
    }
    // Between full reconciliations, shipment changes may not touch the order's own timestamp: re-read the most
    // urgent open shipments that this run did not list (status, deadline and hand-over only; costs are kept).
    let refreshed = 0
    if (!fullSync) {
      const listed = new Set(remote.map(order => order.id))
      const open = await db.order.findMany({ where: { accountId, shipmentStatus: { in: OPEN_SHIPMENT }, orderedAt: { gte: new Date(now - SETTLED_AFTER_DAYS * 86400_000) } },
        orderBy: { shipBy: { sort: 'asc', nulls: 'last' } }, take: OPEN_REFRESH_LIMIT, select: { externalId: true, snapshot: true } })
      for (const row of open) {
        const before = parseStored(row.snapshot)
        const shipmentId = before?.operations.shipmentId
        if (!before || !shipmentId || listed.has(row.externalId)) continue
        try {
          normalized.push(withShipment(before, await readShipmentState(get, shipmentId, before.operations.shippedAt))); refreshed++
          stored.set(row.externalId, row.snapshot)
        } catch (error) {
          if (error instanceof SyncError && error.reconnect) throw error
        }
      }
    }
    const completedAt = new Date()
    let written = 0
    await db.$transaction(async tx => {
      const owned = await tx.marketplaceAccount.updateMany({ where: { id: accountId, syncLock: lock, ...(execution ? { syncLockUntil: { gt: new Date() } } : {}) }, data: { lastSyncAt: completedAt, syncFrom: fullSync ? from : account.syncFrom ?? historyStart, syncTo: to, ...(fullSync ? { lastFullSyncAt: completedAt } : {}), syncError: null, status: 'CONNECTED' } })
      if (!owned.count) throw new SyncError(409, 'A sincronização perdeu sua reserva. Tente novamente.')
      // Orders not found among the snapshots read above are new: no second read is needed.
      const known = new Map([...normalized.map(order => [order.id, undefined] as [string, unknown]), ...stored])
      written = await saveOrders(tx, accountId, normalized, snapshot => snapshot.financials.productsTotal + snapshot.shipping, known)
    }, { timeout: 60000 })
    return { accountId, orders: remote.length, incomplete, reused, refreshed, written, lastSyncAt: completedAt.toISOString(), from: from.toISOString(), to: completedAt.toISOString() }
  } catch (error) {
    const failure = error instanceof SyncError ? error : new SyncError(502, 'Não foi possível importar os dados. Verifique a conexão e tente novamente.')
    await db.marketplaceAccount.updateMany({ where: { id: accountId, syncLock: lock }, data: { syncError: failure.message, ...(failure.reconnect ? { status: 'EXPIRED' } : {}) } })
    throw failure
  } finally {
    if (!execution) await db.marketplaceAccount.updateMany({ where: { id: accountId, syncLock: lock }, data: { syncLock: null, syncLockUntil: null } })
  }
}

export function registerOrderSync(app: FastifyInstance, db: PrismaClient, authenticated: any, origin: string, scheduler?: { enqueue(accountId: string): Promise<void> }) {
  app.get('/companies/:id/orders', { preHandler: authenticated }, async (req: any, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params)
    const member = await db.companyMember.findUnique({ where: { userId_companyId: { userId: req.currentUser.id, companyId: id } } })
    if (!member) return reply.code(404).send({ error: 'Empresa não encontrada.' })
    const accountScope = { companyId: id, ...activeMarketplaceAccounts() }
    const accounts = await db.marketplaceAccount.findMany({ where: accountScope, select: { id: true, marketplace: true, lastSyncAt: true, syncFrom: true, syncTo: true } })
    const rows = await db.order.findMany({ where: { account: accountScope }, select: { snapshot: true, accountId: true }, orderBy: { orderedAt: 'desc' } })
    reply.header('Cache-Control', 'no-store')
    return { orders: rows.filter(row => row.snapshot).map(row => ({ ...(row.snapshot as object), companyId: id, accountId: row.accountId })), coverage: accounts }
  })
  app.post('/companies/:id/accounts/:accountId/sync', { preHandler: authenticated }, async (req: any, reply) => {
    if (req.headers.origin !== origin) return reply.code(403).send({ error: 'Origem não permitida.' })
    const { id, accountId } = z.object({ id: z.string().uuid(), accountId: z.string().uuid() }).parse(req.params)
    const member = await db.companyMember.findUnique({ where: { userId_companyId: { userId: req.currentUser.id, companyId: id } } })
    if (!member) return reply.code(404).send({ error: 'Empresa não encontrada.' })
    if (member.role === 'VIEWER') return reply.code(403).send({ error: 'Somente administradores podem sincronizar contas.' })
    const account = await db.marketplaceAccount.findFirst({ where: { id: accountId, companyId: id, ...(!scheduler ? { marketplace: 'MERCADO_LIVRE' as const } : {}) } })
    if (!account) return reply.code(404).send({ error: 'Conta não encontrada.' })
    try {
      if (scheduler) { await scheduler.enqueue(accountId); return reply.code(202).send({ queued: true, message: 'Atualização agendada. Os dados serão atualizados automaticamente.' }) }
      return await syncAccount(db, accountId)
    }
    catch (error) {
      if (error instanceof SyncError) {
        if (error.diagnostic) req.log.warn({ mercadoLivre: error.diagnostic }, 'ML_REQUEST_FAILED')
        return reply.code(error.code).send({ error: error.message })
      }
      throw error
    }
  })
}
