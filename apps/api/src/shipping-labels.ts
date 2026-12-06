import type { FastifyInstance } from 'fastify'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { vault } from './mercadolivre.js'
import { mercadoLivreSimulator, simulationEnabled } from './mercadolivre-simulator.js'
import { renewMercadoLivreToken, SyncError } from './order-sync.js'
import { LABEL_LIMIT, labelPrintable } from './order-metrics.js'

// Mercado Livre /shipment_labels (doc "Gerenciar Mercado Envios 2", read 2026-12-06): up to 50 shipments per call,
// only status ready_to_ship with substatus ready_to_print or printed (reprints allowed), never fulfillment.
const body = z.object({ accountId: z.string().uuid(), orderIds: z.array(z.string().min(1).max(64)).min(1).max(LABEL_LIMIT), format: z.enum(['pdf', 'zpl2']).default('pdf') })

export function registerShippingLabels(app: FastifyInstance, db: PrismaClient, authenticated: any, origin: string, request: typeof fetch = fetch) {
  app.post('/companies/:id/shipping/labels', { preHandler: authenticated }, async (req: any, reply) => {
    if (req.headers.origin !== origin) return reply.code(403).send({ error: 'Origem não permitida.' })
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params)
    const input = body.parse(req.body)
    const member = await db.companyMember.findUnique({ where: { userId_companyId: { userId: req.currentUser.id, companyId: id } } })
    if (!member) return reply.code(404).send({ error: 'Empresa não encontrada.' })
    // Printing changes the shipment in Mercado Livre (substatus "printed"): administrators only.
    if (member.role === 'VIEWER') return reply.code(403).send({ error: 'Somente administradores podem gerar etiquetas.' })
    const account = await db.marketplaceAccount.findFirst({ where: { id: input.accountId, companyId: id, marketplace: 'MERCADO_LIVRE' }, include: { credentials: true } })
    if (!account) return reply.code(404).send({ error: 'Conta não encontrada.' })
    if (!account.credentials) return reply.code(409).send({ error: 'Reconecte a conta ao Mercado Livre.' })
    const wanted = [...new Set(input.orderIds)]
    const orders = await db.order.findMany({ where: { accountId: account.id, externalId: { in: wanted } }, select: { externalId: true, shipmentId: true, shipmentStatus: true, shipmentSubstatus: true, logisticType: true } })
    if (orders.length !== wanted.length) return reply.code(404).send({ error: 'Pedido não encontrado nesta conta.' })
    const blocked = orders.filter(order => !labelPrintable(order)).map(order => order.externalId)
    if (blocked.length) return reply.code(409).send({ error: `Etiqueta indisponível para ${blocked.length === 1 ? 'o pedido' : 'os pedidos'} ${blocked.join(', ')}: o envio precisa estar pronto para despacho no Mercado Livre.`, orders: blocked })

    let call: typeof fetch = request
    if (account.environment === 'SANDBOX') {
      if (!simulationEnabled()) return reply.code(409).send({ error: 'Contas simuladas do Mercado Livre só funcionam no stage.' })
      call = mercadoLivreSimulator(account.externalId)
    }
    try {
      let tokens = z.object({ accessToken: z.string(), refreshToken: z.string() }).parse(JSON.parse(vault(process.env.TOKEN_ENCRYPTION_KEY ?? '').open(account.credentials.tokenCipher)))
      let cipher = account.credentials.tokenCipher
      const renew = async () => { ({ tokens, cipher } = await renewMercadoLivreToken(db, call, account, tokens, cipher)) }
      if (account.credentials.expiresAt.getTime() <= Date.now() + 60_000) await renew()
      const shipments = [...new Set(orders.map(order => order.shipmentId!))]
      const url = `https://api.mercadolibre.com/shipment_labels?${new URLSearchParams({ shipment_ids: shipments.join(','), response_type: input.format })}`
      let response = await call(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` }, signal: AbortSignal.timeout(30000) })
      if (response.status === 401) { await renew(); response = await call(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` }, signal: AbortSignal.timeout(30000) }) }
      if (!response.ok) {
        // Provider bodies are not returned: they may echo identifiers of the seller or buyers.
        const message = response.status === 400 ? 'O Mercado Livre não liberou a etiqueta: a situação do envio mudou. Aguarde a próxima atualização e tente novamente.'
          : response.status === 403 ? 'O Mercado Livre recusou o acesso às etiquetas. Revise as permissões da aplicação.'
          : response.status === 404 ? 'O Mercado Livre não encontrou o envio.' : `O Mercado Livre não gerou a etiqueta (HTTP ${response.status}). Tente novamente.`
        return reply.code(response.status === 400 || response.status === 404 ? 409 : 502).send({ error: message })
      }
      const type = response.headers.get('content-type') ?? 'application/octet-stream'
      const extension = type.includes('pdf') ? 'pdf' : type.includes('zip') ? 'zip' : 'txt'
      return reply.header('Content-Type', type).header('Cache-Control', 'no-store')
        .header('Content-Disposition', `attachment; filename="etiquetas-mercadolivre.${extension}"`).send(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      if (error instanceof SyncError) return reply.code(error.code).send({ error: error.message })
      throw error
    }
  })
}
