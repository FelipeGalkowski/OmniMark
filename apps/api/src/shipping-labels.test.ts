import Fastify from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerShippingLabels } from './shipping-labels.js'
import { vault } from './mercadolivre.js'
import { mercadoLivreSimulator, SIMULATED_SELLER_ID } from './mercadolivre-simulator.js'

const key = 'ab'.repeat(32), origin = 'https://teste.omnimark.tech'
const companyId = '11111111-1111-4111-8111-111111111111', accountId = '22222222-2222-4222-8222-222222222222'
const ready = (externalId: string, shipmentId = `S${externalId}`) => ({ externalId, shipmentId, shipmentStatus: 'ready_to_ship', shipmentSubstatus: 'ready_to_print', logisticType: 'drop_off' })
let app: ReturnType<typeof Fastify>, db: any, request: ReturnType<typeof vi.fn>, account: any
const post = (payload: unknown, headers: Record<string, string> = { origin }) => app.inject({ method: 'POST', url: `/companies/${companyId}/shipping/labels`, headers, payload: payload as any })

beforeEach(() => {
  vi.stubEnv('TOKEN_ENCRYPTION_KEY', key); vi.stubEnv('WEB_ORIGIN', origin); vi.stubEnv('ML_CLIENT_ID', 'client'); vi.stubEnv('SECRET_KEY_ML', 'secret')
  account = { id: accountId, companyId, marketplace: 'MERCADO_LIVRE', environment: 'PRODUCTION', externalId: '123', credentials: { tokenCipher: vault(key).seal(JSON.stringify({ accessToken: 'old', refreshToken: 'refresh' })), expiresAt: new Date('2099-01-01') } }
  db = {
    companyMember: { findUnique: vi.fn(async () => ({ role: 'ADMIN' })) },
    marketplaceAccount: { findFirst: vi.fn(async () => account) },
    marketplaceCredential: { updateMany: vi.fn(async () => ({ count: 1 })) },
    order: { findMany: vi.fn(async () => [ready('1', 'S1'), ready('2', 'S1'), ready('3', 'S3')]) },
  }
  request = vi.fn(async () => new Response('%PDF-1.4 etiqueta', { headers: { 'Content-Type': 'application/pdf' } }))
  app = Fastify()
  app.setErrorHandler((error: any, _req: any, reply: any) => reply.code(error.name === 'ZodError' ? 400 : 500).send({ error: error.message }))
  registerShippingLabels(app, db, async (req: any) => { req.currentUser = { id: 'user' } }, origin, request as any)
})
afterEach(async () => { await app.close(); vi.unstubAllEnvs() })

it('baixa as etiquetas do Mercado Livre em um arquivo, uma vez por envio', async () => {
  const response = await post({ accountId, orderIds: ['1', '2', '3', '3'] })
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-type']).toBe('application/pdf')
  expect(response.headers['content-disposition']).toBe('attachment; filename="etiquetas-mercadolivre.pdf"')
  expect(response.body).toBe('%PDF-1.4 etiqueta')
  const [url, init] = request.mock.calls[0] as any[]
  expect(url).toBe('https://api.mercadolibre.com/shipment_labels?shipment_ids=S1%2CS3&response_type=pdf')
  expect(init.headers.Authorization).toBe('Bearer old')
  expect(db.order.findMany.mock.calls[0][0].where).toEqual({ accountId, externalId: { in: ['1', '2', '3'] } })
  expect(db.marketplaceAccount.findFirst.mock.calls[0][0].where).toEqual({ id: accountId, companyId, marketplace: 'MERCADO_LIVRE' })
})
it('renova a autorização expirada e repete a chamada uma vez', async () => {
  db.order.findMany.mockResolvedValue([ready('1')])
  request.mockImplementation(async (url: string, init: any) => url.endsWith('/oauth/token') ? new Response(JSON.stringify({ access_token: 'new', refresh_token: 'next', expires_in: 21600, user_id: 123 }))
    : init.headers.Authorization === 'Bearer old' ? new Response('{}', { status: 401 }) : new Response('^XA^XZ', { headers: { 'Content-Type': 'text/plain' } }))
  const response = await post({ accountId, orderIds: ['1'], format: 'zpl2' })
  expect(response.statusCode).toBe(200)
  expect(response.headers['content-disposition']).toContain('etiquetas-mercadolivre.txt')
  expect(request.mock.calls.map(([url]: any[]) => url.split('?')[0])).toEqual(['https://api.mercadolibre.com/shipment_labels', 'https://api.mercadolibre.com/oauth/token', 'https://api.mercadolibre.com/shipment_labels'])
  expect(db.marketplaceCredential.updateMany.mock.calls[0][0].where).toMatchObject({ accountId, tokenCipher: account.credentials.tokenCipher })
})
it('recusa pedidos sem etiqueta disponível, sem chamar o Mercado Livre', async () => {
  db.order.findMany.mockResolvedValue([ready('1'), { ...ready('2'), logisticType: 'fulfillment' }, { ...ready('3'), shipmentSubstatus: 'picked_up' }, { ...ready('4'), shipmentId: null }])
  const response = await post({ accountId, orderIds: ['1', '2', '3', '4'] })
  expect(response.statusCode).toBe(409)
  expect(response.json().orders).toEqual(['2', '3', '4'])
  db.order.findMany.mockResolvedValue([ready('1')])
  expect((await post({ accountId, orderIds: ['1', 'outro'] })).statusCode).toBe(404)
  expect(request).not.toHaveBeenCalled()
})
it('exige origem do app, administrador e no máximo 50 pedidos; não repassa a resposta do Mercado Livre', async () => {
  db.order.findMany.mockResolvedValue([ready('1')])
  expect((await post({ accountId, orderIds: ['1'] }, {})).statusCode).toBe(403)
  db.companyMember.findUnique.mockResolvedValueOnce({ role: 'VIEWER' })
  expect((await post({ accountId, orderIds: ['1'] })).statusCode).toBe(403)
  expect((await post({ accountId, orderIds: Array.from({ length: 51 }, (_, i) => String(i)) })).statusCode).toBe(400)
  request.mockResolvedValue(new Response(JSON.stringify({ error: 'not_printable_status', buyer: 'dados' }), { status: 400 }))
  const refused = await post({ accountId, orderIds: ['1'] })
  expect(refused.statusCode).toBe(409)
  expect(refused.body).not.toContain('dados')
})
it('gera etiqueta simulada para a conta de demonstração do stage', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 29, 21), toFake: ['Date'] })
  try {
    const now = Date.UTC(2026, 10, 29, 21)
    // A paid, not yet shipped simulated order.
    const search = await (await mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now)(`https://api.mercadolibre.com/orders/search?seller=${SIMULATED_SELLER_ID}&order.date_created.from=2026-11-28T00:00:00Z&order.date_created.to=2026-11-29T21:00:00Z&limit=50`)).json()
    let shipmentId: string | undefined
    for (const order of search.results.filter((item: any) => item.shipping)) {
      const shipment = await (await mercadoLivreSimulator(SIMULATED_SELLER_ID, () => now)(`https://api.mercadolibre.com/shipments/${order.shipping.id}`)).json()
      if (shipment.status === 'ready_to_ship') { expect(shipment.substatus).toBe('ready_to_print'); shipmentId = String(order.shipping.id); break }
    }
    expect(shipmentId).toBeDefined()
    account.environment = 'SANDBOX'; account.externalId = SIMULATED_SELLER_ID
    db.order.findMany.mockResolvedValue([ready('A', shipmentId)])
    const response = await post({ accountId, orderIds: ['A'] })
    expect(response.statusCode).toBe(200)
    expect(response.body.startsWith('%PDF-1.4')).toBe(true)
    expect(response.body).toContain('ETIQUETA SIMULADA')
    expect(request).not.toHaveBeenCalled()
    vi.stubEnv('WEB_ORIGIN', 'https://omnimark.tech')
    expect((await post({ accountId, orderIds: ['A'] }, { origin })).statusCode).toBe(409)
  } finally { vi.useRealTimers() }
})
