import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { vault } from './mercadolivre.js'
import { magaluTenant } from './magalu.js'
import { magaluAccountContext, magaluEnvironment, magaluRequestHeaders, MAGALU_SANDBOX_CHANNEL } from './magalu-environment.js'
import { magaluDiagnostic } from './magalu-diagnostic.js'
import { magaluDiagnosticMessage } from './magalu-diagnostic-message.js'

const SKU = 'OMNIMARK-SANDBOX-001'
// Fictitious catalog for the TCC simulation; prices in cents. The first SKU is the original test product.
export const SANDBOX_CATALOG = [
  { sku: SKU, title: 'Produto fictício OmniMark - Sandbox', price: 9990 },
  { sku: 'OMNIMARK-SANDBOX-002', title: 'Fone de ouvido fictício OmniMark', price: 14990 },
  { sku: 'OMNIMARK-SANDBOX-003', title: 'Garrafa térmica fictícia OmniMark', price: 5990 },
  { sku: 'OMNIMARK-SANDBOX-004', title: 'Mochila fictícia OmniMark', price: 18990 },
  { sku: 'OMNIMARK-SANDBOX-005', title: 'Luminária de mesa fictícia OmniMark', price: 12950 },
  { sku: 'OMNIMARK-SANDBOX-006', title: 'Kit de canecas fictício OmniMark', price: 7490 },
  { sku: 'OMNIMARK-SANDBOX-007', title: 'Teclado sem fio fictício OmniMark', price: 21990 },
  { sku: 'OMNIMARK-SANDBOX-008', title: 'Organizador de mesa fictício OmniMark', price: 3990 },
] as const
const PAYMENTS = [['pix', 5], ['credit_card', 4], ['bank_slip', 1]] as const
type OrdersOptions = { count: number; random?: () => number; pause?: (ms: number) => Promise<unknown> }
class SeedError extends Error {
  constructor(message: string, public diagnostic?: object) { super(message) }
}

export async function seedMagaluSandbox(db: PrismaClient, action: 'catalog' | 'order' | 'orders' | 'approve', request: typeof fetch = fetch, approvalTarget?: { code: string; deliveryIds: string[] }, ordersOptions?: OrdersOptions) {
  if (process.env.WEB_ORIGIN !== 'https://teste.omnimark.tech' || magaluEnvironment().environment !== 'SANDBOX') throw new SeedError('A geração de dados fictícios exige o stage e MAGALU_ENVIRONMENT=sandbox.')
  const accounts = await db.marketplaceAccount.findMany({ where: { marketplace: 'MAGALU', environment: 'SANDBOX', status: 'CONNECTED' }, include: { credentials: true }, take: 2 })
  if (accounts.length !== 1) throw new SeedError('Conecte exatamente uma conta Magalu de sandbox antes de gerar os dados de teste.')
  const account = accounts[0]
  const context = magaluAccountContext(account)
  if (!account.credentials || account.credentials.expiresAt.getTime() <= Date.now() + 90000) throw new SeedError('Aguarde a renovação automática da autorização Magalu antes de gerar dados de teste.')
  const tokens = z.object({ accessToken: z.string(), refreshToken: z.string() }).parse(JSON.parse(vault(process.env.TOKEN_ENCRYPTION_KEY ?? '').open(account.credentials.tokenCipher)))
  if (magaluTenant(tokens.accessToken) !== account.externalId) throw new SeedError('A autorização não corresponde à conta de sandbox.')
  const secrets = [tokens.accessToken, tokens.refreshToken, account.externalId, context.sellerId, process.env.MAGALU_CLIENT_SECRET ?? '', process.env.TOKEN_ENCRYPTION_KEY ?? '']
  const channel = { id: MAGALU_SANDBOX_CHANNEL }
  async function call(method: 'GET' | 'POST' | 'PUT', path: string, body?: object, allowMissing = false, allowConflict = false) {
    // This utility has no production fallback and never retries writes.
    const response = await request(`https://api-sandbox.magalu.com${path}`, { method, redirect: 'error',
      headers: { ...magaluRequestHeaders(tokens.accessToken, context), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000) })
    const payload = await response.json().catch(() => null)
    if (response.status === 404 && allowMissing) return { missing: true, status: response.status, payload }
    // Price and stock writes answer 409 when the SKU was already prepared by an earlier run.
    if (response.status === 409 && allowConflict) return { missing: false, status: response.status, payload }
    if (!response.ok) throw new SeedError('A Magalu não concluiu a operação de teste.', {
      ...magaluDiagnostic(response, action === 'catalog' ? 'sandbox.catalog' : 'sandbox.order', payload), providerMessage: magaluDiagnosticMessage(payload, secrets),
    })
    return { missing: false, status: response.status, payload }
  }

  if (action === 'approve') {
    const code = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).parse(approvalTarget?.code)
    const deliveryIds = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1).max(10).parse(approvalTarget?.deliveryIds)
    await call('PUT', `/v1/samples/orders/${encodeURIComponent(code)}`, { channel, deliveries: deliveryIds.map(deliveryId => ({ id: deliveryId })), status: 'approved' })
    return { state: 'approval_requested', code, message: 'Solicitação de aprovação do pedido fictício enviada. A rotina automática consultará o resultado.' }
  }

  if (action === 'catalog') {
    // Each run either submits a missing product or (once it exists) its price and stock. Repeat until every SKU is prepared.
    const submitted: string[] = [], prepared: string[] = []
    for (const product of SANDBOX_CATALOG) {
      const existing = await call('GET', `/seller/v1/portfolios/skus/${product.sku}`, undefined, true)
      if (existing.missing) {
        await call('POST', '/seller/v1/portfolios/skus', {
          sku: product.sku, title: product.title, description: 'Produto criado exclusivamente para testar o TCC OmniMark no sandbox da Magalu.',
          brand: 'OmniMark Teste', group: { id: product.sku, main_variation: true }, channels: [channel],
          identifiers: [], has_ean: false, datasheet: [{ name: 'Finalidade', value: 'Teste de integração' }], attributes: [],
          dimensions: ['package', 'product'].map(name => ({ name, height: { unit: 'cm', value: 10 }, width: { unit: 'cm', value: 10 }, length: { unit: 'cm', value: 10 }, weight: { unit: 'g', value: 100 } })),
          images: [{ reference: 'https://teste.omnimark.tech/sandbox-product.jpg', type: 'image/jpeg' }], videos: [], podcasts: [], active: true, type: 'product', extra_data: [],
        })
        submitted.push(product.sku)
        continue
      }
      await call('POST', `/seller/v1/portfolios/prices/${product.sku}`, { channel, currency: 'BRL', normalizer: 100, list_price: product.price, price: product.price }, false, true)
      await call('POST', `/seller/v1/portfolios/stocks/${product.sku}`, { channel, quantity: 100, type: 'AVAILABLE' }, false, true)
      prepared.push(product.sku)
    }
    return submitted.length
      ? { state: 'product_submitted', sku: submitted[0], submitted, prepared, message: `${submitted.length} produto(s) fictício(s) enviados à Magalu. Aguarde o processamento e repita --catalog para preparar preço e estoque.` }
      : { state: 'catalog_submitted', sku: SKU, prepared, message: 'Preços e estoques fictícios enviados. Após o processamento da Magalu, use --orders N para criar pedidos de teste.' }
  }

  if (action === 'orders') {
    const count = z.number().int().min(1).max(20).parse(ordersOptions?.count)
    const roll = ordersOptions?.random ?? Math.random
    const pause = ordersOptions?.pause ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)))
    const pick = <T,>(items: readonly (readonly [T, number])[]) => { let left = roll() * items.reduce((sum, [, weight]) => sum + weight, 0); for (const [value, weight] of items) if ((left -= weight) < 0) return value; return items[items.length - 1][0] }
    const orders: { code?: string; sku: string; quantity: number; payment: string; outcome: 'approved' | 'cancelled' | 'pending' | 'approval_failed' | 'cancel_failed' }[] = []
    let failures = 0
    let lastFailure: object | undefined
    for (let index = 0; index < count && failures < 2; index++) {
      if (index) await pause(1500)
      const product = SANDBOX_CATALOG[Math.floor(roll() * SANDBOX_CATALOG.length)]
      const quantity = pick([[1, 7], [2, 2], [3, 1]] as const)
      const payment = pick(PAYMENTS)
      let created
      try { created = await call('POST', '/v1/samples/orders', { channel, deliveries: [{ items: [{ info: { sku: product.sku }, quantity }] }], payments: [{ method: payment }] }) }
      catch (error) { if (!(error instanceof SeedError)) throw error; failures++; lastFailure = error.diagnostic; continue } // never retried: a repeat could duplicate an order
      failures = 0
      const payload = created.payload?.order ?? created.payload?.data ?? created.payload
      const result = z.object({ code: z.string().min(1).max(128), deliveries: z.array(z.object({ id: z.string().min(1).max(128) })).min(1) }).safeParse(payload)
      const outcome = pick([['approved', 8], ['cancelled', 1], ['pending', 1]] as const)
      if (!result.success || outcome === 'pending') { orders.push({ code: result.success ? result.data.code : undefined, sku: product.sku, quantity, payment, outcome: 'pending' }); continue }
      try {
        await call('PUT', `/v1/samples/orders/${encodeURIComponent(result.data.code)}`, { channel, deliveries: result.data.deliveries.map(delivery => ({ id: delivery.id })), status: outcome })
        orders.push({ code: result.data.code, sku: product.sku, quantity, payment, outcome })
      } catch (error) {
        if (!(error instanceof SeedError)) throw error
        orders.push({ code: result.data.code, sku: product.sku, quantity, payment, outcome: outcome === 'approved' ? 'approval_failed' : 'cancel_failed' })
      }
    }
    const total = (outcome: string) => orders.filter(order => order.outcome === outcome).length
    return { state: 'orders_created', requested: count, created: orders.length, approved: total('approved'), cancelled: total('cancelled'), pending: total('pending') + total('approval_failed') + total('cancel_failed'),
      stoppedAfterFailures: failures >= 2, orders, ...(failures >= 2 ? { lastFailure } : {}),
      message: failures >= 2 ? 'A Magalu recusou duas criações seguidas; a geração foi interrompida sem repetir pedidos. Confira se --catalog já preparou preço e estoque.' : 'Pedidos fictícios criados. A rotina automática do OmniMark importará os dados.' }
  }

  const created = await call('POST', '/v1/samples/orders', { channel, deliveries: [{ items: [{ info: { sku: SKU }, quantity: 1 }] }], payments: [{ method: 'pix' }] })
  const payload = created.payload?.order ?? created.payload?.data ?? created.payload
  const result = z.object({ id: z.string().min(1).max(128).optional(), code: z.string().min(1).max(128).optional(), deliveries: z.array(z.object({ id: z.string().min(1).max(128) })).optional() }).safeParse(payload)
  let approval: 'requested' | 'pending' = 'pending'
  let approvalDiagnostic: object | undefined
  if (result.success && result.data.code && result.data.deliveries?.length) {
    try {
      // The samples route names its path parameter "id", but resolves the commercial code.
      await call('PUT', `/v1/samples/orders/${encodeURIComponent(result.data.code)}`, { channel, deliveries: result.data.deliveries.map(delivery => ({ id: delivery.id })), status: 'approved' })
      approval = 'requested'
    } catch (error) { if (error instanceof SeedError) approvalDiagnostic = error.diagnostic }
  }
  return { state: 'order_created', sku: SKU, ...(result.success ? { id: result.data.id, code: result.data.code, deliveryIds: result.data.deliveries?.map(delivery => delivery.id) } : {}), approval, approvalDiagnostic,
    message: approval === 'requested' ? 'Pedido fictício criado e aprovação solicitada. A rotina automática importará os dados.' : 'Pedido fictício criado. A aprovação ainda precisa ser confirmada; use --approve com o código do pedido (campo code) e os IDs das entregas, sem repetir --order.' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const action = process.argv[2]
  if (action !== '--catalog' && action !== '--order' && action !== '--orders' && action !== '--approve') { console.error('Use --catalog, --order, --orders QUANTIDADE (1 a 20) ou --approve CODIGO_DO_PEDIDO ID_DA_ENTREGA [...].'); process.exitCode = 1 }
  else {
    const db = new PrismaClient()
    try { console.log(JSON.stringify(await seedMagaluSandbox(db, action === '--catalog' ? 'catalog' : action === '--order' ? 'order' : action === '--orders' ? 'orders' : 'approve', fetch,
      action === '--approve' ? { code: process.argv[3], deliveryIds: process.argv.slice(4) } : undefined, action === '--orders' ? { count: Number(process.argv[3] ?? 5) } : undefined), null, 2)) }
    catch (error) { console.error(JSON.stringify(error instanceof SeedError ? { error: error.message, diagnostic: error.diagnostic } : { error: 'Não foi possível concluir a operação de sandbox. Nenhuma credencial foi exibida.' }, null, 2)); process.exitCode = 1 }
    finally { await db.$disconnect() }
  }
}
