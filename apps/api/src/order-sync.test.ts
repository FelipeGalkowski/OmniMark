import { afterEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { normalizeOrder, providerFailureDetail, readAllOrders, readReturns, readShipBy, readShippedAt, registerOrderSync, syncAccount } from './order-sync.js'
import { vault } from './mercadolivre.js'

const seller = '42'
const companyId = '2a741c2f-c591-41c3-9bc3-92db19003e1d'
const accountId = '4a741c2f-c591-41c3-9bc3-92db19003e1d'
const raw = (id = 1) => ({ id, seller: { id: 42 }, currency_id: 'BRL', date_created: '2026-09-20T12:00:00Z', status: 'paid', total_amount: 190, order_items: [{ item: { title: 'Produto' }, quantity: 2, unit_price: 100 }], payments: [{ id: 10, status: 'approved', transaction_amount_refunded: 30 }], tags: ['no_shipping'] })
const key = 'ab'.repeat(32)
function database(expired = false) {
  const db: any = {
    marketplaceAccount: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => ({ externalId: seller, credentials: { tokenCipher: vault(key).seal(JSON.stringify({ accessToken: 'old', refreshToken: 'refresh' })), expiresAt: new Date(Date.now() + (expired ? -1000 : 600000)) } })),
    },
    marketplaceCredential: { updateMany: vi.fn(async () => ({ count: 1 })) },
    order: { upsert: vi.fn(async () => ({ id: 'saved' })), findMany: vi.fn(async () => []) },
    orderItem: { deleteMany: vi.fn(), createMany: vi.fn() },
    $transaction: vi.fn(async (fn: any) => fn(db)),
  }
  return db
}
afterEach(() => vi.unstubAllEnvs())

describe('Importação de pedidos', () => {
  it('registra o motivo do fornecedor sem tokens, dados extras ou identificadores', () => {
    const detail = providerFailureDetail({ error: 'bad_request', message: 'Invalid filter access-secret for 123456789 user@example.test', cause: [{ code: 'unsupported_filter', message: 'refresh-secret' }], private_data: 'never-log-this' }, ['access-secret', 'refresh-secret'])
    expect(detail).toContain('Invalid filter')
    expect(detail).toContain('unsupported_filter')
    for (const secret of ['access-secret', 'refresh-secret', '123456789', 'user@example.test', 'never-log-this']) expect(detail).not.toContain(secret)
  })
  it('consulta devoluções e deduplica o mesmo retorno em reclamações distintas', async () => {
    const claim = (id: number) => ({ id, type: 'return', related_entities: ['return'], players: [{ type: 'seller', user_id: 42 }] })
    const get = vi.fn().mockResolvedValueOnce({ paging: { total: 2 }, data: [claim(1), claim(2)] })
      .mockResolvedValueOnce({ id: 99, status: 'delivered', shipments: [{ destination: { address: 'private' } }] })
      .mockResolvedValueOnce({ id: 99, status: 'delivered' })
    expect(await readReturns(get, '123', seller)).toEqual([{ id: '99', status: 'completed' }])
    expect(get.mock.calls[0][0]).toContain('order_id=123')
  })
  it('não converte estado novo ou falha de acesso em zero devoluções', async () => {
    const get = vi.fn().mockResolvedValueOnce({ paging: { total: 1 }, data: [{ id: 1, type: 'return', related_entities: ['return'], players: [{ type: 'seller', user_id: 42 }] }] })
      .mockResolvedValueOnce({ id: 99, status: 'unknown-new-status' })
    await expect(readReturns(get, '123', seller)).rejects.toThrow()
    await expect(readReturns(vi.fn().mockRejectedValue(new Error('403')), '123', seller)).rejects.toThrow()
  })
  it('preserva total do fornecedor, deduplica pagamentos e identifica informações ausentes', () => {
    const input = raw(); input.payments.push(input.payments[0])
    const result = normalizeOrder(input, seller, null)
    expect(result.shippingKnown).toBe(false)
    expect(result.financials).toMatchObject({ productsTotal: 190, refundsKnown: true, returnsKnown: false })
    expect(result.financials.refunds).toHaveLength(1)
    expect(result.financials.refunds[0].amount).toBe(30)
    expect(normalizeOrder({ ...raw(), payments: [{ id: 1, status: 'approved' }] }, seller, 0).financials.refundsKnown).toBe(false)
  })
  it('rejeita pedidos de outro vendedor e IDs numéricos imprecisos', () => {
    expect(() => normalizeOrder(raw(), '99', 0)).toThrow(/outro vendedor/)
    expect(() => normalizeOrder(raw(Number.MAX_SAFE_INTEGER + 1), seller, 0)).toThrow()
  })
  it('inclui cancelados na consulta e percorre todas as páginas', async () => {
    const get = vi.fn().mockResolvedValueOnce({ results: [raw()], paging: { total: 2 } }).mockResolvedValueOnce({ results: [raw(2)], paging: { total: 2 } })
      .mockResolvedValueOnce({ results: [{ ...raw(2), status: 'cancelled' }], paging: { total: 2 } })
      .mockResolvedValueOnce({ results: [{ ...raw(3), status: 'cancelled' }], paging: { total: 2 } })
    const result = await readAllOrders(get, seller, new Date('2026-01-01'), new Date('2026-10-01'))
    expect(result).toHaveLength(3)
    expect(result.find(order => order.id === '2')?.status).toBe('cancelled')
    expect(new URL(get.mock.calls[0][0], 'https://api.mercadolibre.com').searchParams.has('order.status')).toBe(false)
    expect(get.mock.calls[1][0]).toContain('offset=1')
    expect(get.mock.calls[2][0]).toContain('order.status=cancelled')
    expect(get.mock.calls[2][0]).toContain('offset=0')
    expect(get.mock.calls[3][0]).toContain('offset=1')
  })
  it('envia o formato documentado de datas e ordenação à busca de pedidos', async () => {
    const get = vi.fn(async (path: string) => {
      const params = new URL(path, 'https://api.mercadolibre.com').searchParams
      expect(params.get('order.date_created.from')).toBe('2026-01-01T00:00:00.000-00:00')
      expect(params.get('order.date_created.to')).toBe('2026-10-01T00:00:00.000-00:00')
      expect(params.get('sort')).toBe('date_desc')
      expect([null, 'cancelled']).toContain(params.get('order.status'))
      return { results: [], paging: { total: 0 } }
    })
    expect(await readAllOrders(get, seller, new Date('2026-01-01'), new Date('2026-10-01'))).toEqual([])
  })
  it('não filtra por estados rejeitados, mas aceita esses estados nos pedidos retornados', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.includes('/claims/')) return new Response(JSON.stringify({ data: [], paging: { total: 0 } }))
      const status = url.searchParams.get('order.status')
      if (status && status !== 'cancelled') return new Response(JSON.stringify({ error: 'bad_request', message: `Invalid filters: [${status}]` }), { status: 400 })
      const results = status === 'cancelled' ? [{ ...raw(3), status: 'cancelled' }] : [{ ...raw(), status: 'partially_refunded' }, { ...raw(2), status: 'pending_cancel' }]
      return new Response(JSON.stringify({ results, paging: { total: results.length } }))
    })
    expect(await syncAccount(db, accountId, request)).toMatchObject({ orders: 3 })
    expect(db.order.upsert).toHaveBeenCalledTimes(3)
    expect(db.$transaction).toHaveBeenCalledOnce()
  })
  it('identifica filtro de data rejeitado sem expor a resposta privada do fornecedor', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    const request = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toEqual({ Authorization: 'Bearer old' })
      return new Response(JSON.stringify({ error: 'bad_request', message: 'Invalid date_created filter', private_data: 'must-not-leak' }), { status: 400 })
    })
    await expect(syncAccount(db, accountId, request)).rejects.toThrow('parâmetro de período inválido')
    expect(JSON.stringify(db.marketplaceAccount.updateMany.mock.calls)).not.toContain('must-not-leak')
    expect(db.order.upsert).not.toHaveBeenCalled()
  })
  it('não publica paginação repetida ou alterada', async () => {
    for (const second of [{ results: [raw()], paging: { total: 2 } }, { results: [], paging: { total: 3 } }]) {
      const get = vi.fn().mockResolvedValueOnce({ results: [raw()], paging: { total: 2 } }).mockResolvedValueOnce(second)
      await expect(readAllOrders(get, seller, new Date('2026-01-01'), new Date('2026-10-01'))).rejects.toThrow()
    }
  })
  it('não publica resultados parciais quando a consulta de cancelados falha', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ results: [raw()], paging: { total: 1 } })))
      .mockResolvedValueOnce(new Response('{}', { status: 400 }))
    await expect(syncAccount(db, accountId, request)).rejects.toThrow('HTTP 400')
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.order.upsert).not.toHaveBeenCalled()
  })
  it('persiste pedidos somente após leitura completa e libera a reserva', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    const request = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).includes('/claims/') ? { data: [], paging: { total: 0 } } : { results: [raw()], paging: { total: 1 } })))
    expect(await syncAccount(db, accountId, request)).toMatchObject({ orders: 1, incomplete: 0 })
    expect(db.order.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { accountId_externalId: { accountId, externalId: '1' } } }))
    expect(db.marketplaceAccount.updateMany.mock.lastCall[0].data).toEqual({ syncLock: null, syncLockUntil: null })
  })
  it('grava dados de envio, prazo de despacho, SKU, anúncio e tarifa bruta do fornecedor', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    const order = (id: number, shipment: number) => ({ ...raw(id), tags: [], shipping: { id: shipment },
      order_items: [{ item: { title: 'Produto', id: 'MLB123', seller_sku: 'SKU-1' }, quantity: 2, unit_price: 100, sale_fee: 12.5 }] })
    const shipments: Record<string, unknown> = {
      '/shipments/71': { status: 'ready_to_ship', substatus: 'ready_to_print', logistic: { mode: 'me2', type: 'drop_off' } },
      '/shipments/72': { status: 'ready_to_ship', substatus: 'in_warehouse', logistic: { mode: 'me2', type: 'fulfillment' } },
      '/shipments/71/sla': { status: 'on_time', expected_date: '2026-09-22T23:59:59-03:00' },
    }
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.includes('/claims/')) return new Response(JSON.stringify({ data: [], paging: { total: 0 } }))
      if (url.pathname === '/orders/search') return new Response(JSON.stringify(url.searchParams.get('order.status') ? { results: [], paging: { total: 0 } } : { results: [order(1, 71), order(2, 72)], paging: { total: 2 } }))
      const id = url.pathname.match(/^\/shipments\/(\d+)/)![1]
      if (url.pathname.endsWith('/costs')) return new Response(JSON.stringify({ receiver: { cost: 10 }, senders: [{ user_id: 42, cost: 8.19 }, { user_id: 7, cost: 3 }] }))
      if (url.pathname.endsWith('/orders')) return new Response(JSON.stringify([{ order_id: id === '71' ? 1 : 2 }]))
      return shipments[url.pathname] ? new Response(JSON.stringify(shipments[url.pathname])) : new Response('{}', { status: 404 })
    })
    await syncAccount(db, accountId, request)
    const paths = request.mock.calls.map(([input]) => new URL(String(input)).pathname)
    expect(paths).toContain('/shipments/71/sla')
    expect(paths).not.toContain('/shipments/72/sla')
    const saved = db.order.upsert.mock.calls.map(([args]: any[]) => args.create)
    expect(saved[0]).toMatchObject({ marketplaceStatus: 'paid', shipmentId: '71', shipmentStatus: 'ready_to_ship', shipmentSubstatus: 'ready_to_print',
      logisticType: 'drop_off', shipBy: new Date('2026-09-23T02:59:59Z'), buyerShipping: 10, sellerShippingCost: 8.19, marketplaceFee: null })
    expect(saved[1]).toMatchObject({ logisticType: 'fulfillment', shipBy: null })
    expect(db.orderItem.createMany.mock.calls[0][0].data).toEqual([{ orderId: 'saved', title: 'Produto', quantity: 2, unitPrice: 100, externalSku: 'SKU-1', listingId: 'MLB123', saleFee: 12.5 }])
  })
  it('mantém o pedido quando prazo, logística ou tarifa vêm ausentes ou inválidos', async () => {
    const result = normalizeOrder({ ...raw(), order_items: [{ item: { title: 'Produto', seller_sku: 123 }, quantity: 1, unit_price: 50, sale_fee: -1 }] }, seller, 0)
    expect(result.items[0]).toMatchObject({ sku: null, listingId: null, saleFee: null })
    expect(result.operations).toMatchObject({ marketplaceStatus: 'paid', shipmentId: null, shipBy: null, sellerShippingCost: null })
    expect(await readShipBy(vi.fn().mockRejectedValue(new Error('404')), '1', 'ready_to_ship', 'drop_off')).toBeNull()
    expect(await readShipBy(vi.fn(), '1', 'cancelled', 'drop_off')).toBeNull()
  })
  it('reaproveita pedidos encerrados e sem alteração na reconciliação completa, sem chamadas extras nem gravação', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const remoteOrder = (date: string) => ({ ...raw(), date_created: date, last_updated: '2026-02-01T10:00:00.000-03:00', tags: [], shipping: { id: 81 } })
    const storedFrom = (order: any) => {
      const snapshot = normalizeOrder(order, seller, 10, { status: 'delivered', logisticType: 'drop_off', shippedAt: '2026-01-12T10:00:00.000Z', sellerCost: 5 })
      snapshot.financials.returnsKnown = true
      return JSON.parse(JSON.stringify(snapshot))
    }
    for (const [date, reused] of [['2026-01-10T12:00:00Z', true], [new Date(Date.now() - 5 * 86400_000).toISOString(), false]] as const) {
      const db = database(), order = remoteOrder(date)
      db.order.findMany.mockResolvedValueOnce([{ externalId: '1', snapshot: storedFrom(order) }])
      const request = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        if (url.pathname === '/orders/search') return new Response(JSON.stringify(url.searchParams.get('order.status') ? { results: [], paging: { total: 0 } } : { results: [order], paging: { total: 1 } }))
        if (url.pathname.includes('/claims/')) return new Response(JSON.stringify({ data: [], paging: { total: 0 } }))
        if (url.pathname.endsWith('/costs')) return new Response(JSON.stringify({ receiver: { cost: 10 }, senders: [{ user_id: 42, cost: 5 }] }))
        if (url.pathname.endsWith('/orders')) return new Response(JSON.stringify([{ order_id: 1 }]))
        if (url.pathname.endsWith('/history')) return new Response(JSON.stringify([{ status: 'shipped', date: '2026-01-12T10:00:00Z' }]))
        return new Response(JSON.stringify({ status: 'delivered', logistic: { type: 'drop_off' } }))
      })
      const result = await syncAccount(db, accountId, request)
      const paths = request.mock.calls.map(([input]) => new URL(String(input)).pathname)
      expect(result).toMatchObject({ orders: 1, reused: reused ? 1 : 0, written: 0 })
      expect(paths.some(path => path.startsWith('/shipments') || path.includes('/claims/'))).toBe(!reused)
      expect(db.order.upsert).not.toHaveBeenCalled()
    }
  })
  it('atualiza envios em aberto não listados entre reconciliações e registra a data de entrega à transportadora', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database(), account = await db.marketplaceAccount.findUniqueOrThrow()
    account.lastFullSyncAt = new Date(); account.syncTo = new Date(Date.now() - 300000)
    db.marketplaceAccount.findUniqueOrThrow.mockResolvedValue(account)
    const open = normalizeOrder({ ...raw(5), date_created: new Date(Date.now() - 2 * 86400_000).toISOString(), tags: [], shipping: { id: 91 } }, seller, 10,
      { status: 'ready_to_ship', substatus: 'ready_to_print', logisticType: 'drop_off', shipBy: '2026-12-02T23:59:59.000Z', sellerCost: 5 })
    db.order.findMany.mockResolvedValueOnce([{ externalId: '5', snapshot: JSON.parse(JSON.stringify(open)) }])
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/orders/search') return new Response(JSON.stringify({ results: [], paging: { total: 0 } }))
      if (url.pathname === '/shipments/91/history') return new Response(JSON.stringify([
        { status: 'ready_to_ship', substatus: 'printed', date: '2026-12-01T08:00:00Z' },
        { status: 'ready_to_ship', substatus: 'picked_up', date: '2026-12-01T10:00:00Z' },
        { status: 'shipped', substatus: null, date: '2026-12-01T15:00:00Z' }]))
      if (url.pathname === '/shipments/91') return new Response(JSON.stringify({ status: 'shipped', substatus: 'out_for_delivery', logistic: { type: 'drop_off' } }))
      return new Response('{}', { status: 404 })
    })
    const result = await syncAccount(db, accountId, request)
    expect(result).toMatchObject({ orders: 0, refreshed: 1, written: 1 })
    expect(db.order.findMany.mock.calls[0][0]).toMatchObject({ where: { accountId, shipmentStatus: { in: ['pending', 'handling', 'ready_to_ship', 'shipped'] } }, take: 100 })
    const paths = request.mock.calls.map(([input]) => new URL(String(input)).pathname)
    expect(paths).not.toContain('/shipments/91/costs'); expect(paths).not.toContain('/shipments/91/sla')
    expect(db.order.upsert.mock.calls[0][0].update).toMatchObject({ status: 'shipped', shipmentStatus: 'shipped', shipmentSubstatus: 'out_for_delivery',
      shipBy: null, shippedAt: new Date('2026-12-01T10:00:00Z'), sellerShippingCost: 5, buyerShipping: 10 })
  })
  it('lê a data de envio no histórico e trata histórico ausente como desconhecido', async () => {
    expect(await readShippedAt(vi.fn(async () => [{ status: 'handling', date: '2026-12-01T08:00:00Z' }, { status: 'ready_to_ship', substatus: 'dropped_off', date: '2026-12-01T09:00:00Z' }]), '1')).toBe('2026-12-01T09:00:00.000Z')
    expect(await readShippedAt(vi.fn(async () => [{ status: 'handling', date: '2026-12-01T08:00:00Z' }]), '1')).toBeNull()
    expect(await readShippedAt(vi.fn().mockRejectedValue(new Error('404')), '1')).toBeNull()
  })
  it('renova e grava o refresh token rotacionado antes de consultar pedidos', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key); vi.stubEnv('ML_CLIENT_ID', '123'); vi.stubEnv('SECRET_KEY_ML', 'secret')
    const db = database(true)
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'new', refresh_token: 'rotated', expires_in: 21600, user_id: 42 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [], paging: { total: 0 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [], paging: { total: 0 } })))
    expect(await syncAccount(db, accountId, request)).toMatchObject({ orders: 0 })
    const cipher = db.marketplaceCredential.updateMany.mock.calls[0][0].data.tokenCipher
    expect(JSON.parse(vault(key).open(cipher))).toEqual({ accessToken: 'new', refreshToken: 'rotated' })
    expect(request.mock.calls[1][1].headers.Authorization).toBe('Bearer new')
  })
  it('preserva os dados existentes quando o fornecedor falha', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database()
    await expect(syncAccount(db, accountId, vi.fn(async () => new Response('{}', { status: 403 })))).rejects.toThrow()
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.order.upsert).not.toHaveBeenCalled()
    expect(db.marketplaceAccount.updateMany.mock.calls.some(([args]: any[]) => args.data.syncError)).toBe(true)
  })
  it('impede sincronizações concorrentes', async () => {
    const db = database(); db.marketplaceAccount.updateMany.mockResolvedValueOnce({ count: 0 })
    const request = vi.fn()
    await expect(syncAccount(db, accountId, request)).rejects.toMatchObject({ code: 409 })
    expect(request).not.toHaveBeenCalled()
  })
  it('consulta alterações entre importações completas sem reduzir a cobertura do histórico', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database(), account = await db.marketplaceAccount.findUniqueOrThrow()
    account.lastFullSyncAt = new Date(); account.syncTo = new Date(Date.now() - 300000); account.syncFrom = new Date('2025-10-21T00:00:00Z')
    db.marketplaceAccount.findUniqueOrThrow.mockResolvedValue(account)
    const request = vi.fn(async (_input: string | URL | Request) => new Response(JSON.stringify({ results: [], paging: { total: 0 } })))
    await syncAccount(db, accountId, request)
    const params = new URL(String(request.mock.calls[0][0])).searchParams
    expect(params.has('order.date_last_updated.from')).toBe(true)
    expect(params.has('order.date_created.from')).toBe(false)
    const persisted = db.marketplaceAccount.updateMany.mock.calls.find(([args]: any[]) => args.data.lastSyncAt)[0]
    expect(persisted.data.syncFrom).toEqual(account.syncFrom)
    expect(persisted.data.lastFullSyncAt).toBeUndefined()
  })
  it('respeita o Retry-After sem insistir na API quando o fornecedor limita consultas', async () => {
    vi.stubEnv('TOKEN_ENCRYPTION_KEY', key)
    const db = database(), request = vi.fn(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '900' } }))
    await expect(syncAccount(db, accountId, request)).rejects.toMatchObject({ code: 429, retryAfterMs: 900000 })
    expect(request).toHaveBeenCalledOnce(); expect(db.order.upsert).not.toHaveBeenCalled()
  })
  it('o botão agenda e responde sem esperar a importação em segundo plano', async () => {
    const app = Fastify(), enqueue = vi.fn(async () => {})
    const db: any = { companyMember: { findUnique: vi.fn(async () => ({ role: 'OWNER' })) }, marketplaceAccount: { findFirst: vi.fn(async () => ({ id: accountId, marketplace: 'MAGALU' })) } }
    registerOrderSync(app, db, async (req: any) => { req.currentUser = { id: 'user' } }, 'https://example.test', { enqueue })
    try {
      const response = await app.inject({ method: 'POST', url: `/companies/${companyId}/accounts/${accountId}/sync`, headers: { origin: 'https://example.test' } })
      expect(response.statusCode).toBe(202); expect(response.json().queued).toBe(true)
      expect(enqueue).toHaveBeenCalledWith(accountId)
      expect(db.marketplaceAccount.findFirst.mock.calls[0][0].where.marketplace).toBeUndefined()
    } finally { await app.close() }
  })
  it('restringe pedidos e cobertura à empresa e ao ambiente Magalu ativo', async () => {
    vi.stubEnv('MAGALU_ENVIRONMENT', 'sandbox')
    const app = Fastify()
    const db: any = {
      companyMember: { findUnique: vi.fn(async () => ({ role: 'OWNER' })) },
      marketplaceAccount: { findMany: vi.fn(async () => []) },
      order: { findMany: vi.fn(async () => []) },
    }
    registerOrderSync(app, db, async (req: any) => { req.currentUser = { id: 'user' } }, 'https://example.test')
    try {
      expect((await app.inject(`/companies/${companyId}/orders`)).statusCode).toBe(200)
      const scope = { companyId, OR: [{ marketplace: { notIn: ['MAGALU', 'SHOPEE'] } }, { marketplace: 'MAGALU', environment: 'SANDBOX' }, { marketplace: 'SHOPEE', environment: 'SANDBOX' }] }
      expect(db.marketplaceAccount.findMany.mock.calls[0][0].where).toEqual(scope)
      expect(db.order.findMany.mock.calls[0][0].where).toEqual({ account: scope })
    } finally { await app.close() }
  })
  it('nega leitura sem vínculo e sincronização por leitor ou origem externa', async () => {
    const app = Fastify()
    const db: any = { companyMember: { findUnique: vi.fn(async () => null) } }
    registerOrderSync(app, db, async (req: any) => { req.currentUser = { id: 'user' } }, 'https://example.test')
    try {
      expect((await app.inject(`/companies/${companyId}/orders`)).statusCode).toBe(404)
      const url = `/companies/${companyId}/accounts/${accountId}/sync`
      expect((await app.inject({ method: 'POST', url })).statusCode).toBe(403)
      db.companyMember.findUnique.mockResolvedValue({ role: 'VIEWER' })
      expect((await app.inject({ method: 'POST', url, headers: { origin: 'https://example.test' } })).statusCode).toBe(403)
    } finally { await app.close() }
  })
})
