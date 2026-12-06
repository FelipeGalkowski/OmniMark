import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Prisma, PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { activeMarketplaceAccounts } from './magalu-environment.js'
import { csvHeader, csvRow, dashboardMetrics, MARKETPLACE_FULFILLMENT, MARKETPLACE_IDS, monthKey, ORDER_STATUSES, type ExportOrder } from './order-metrics.js'

const WEB_MARKETPLACE: Record<string, string> = { MERCADO_LIVRE: 'mercadolivre', MAGALU: 'magalu', AMAZON: 'amazon', SHOPEE: 'shopee' }
export const EXPORT_LIMIT = 20000
const MAX_RANGE_DAYS = 1100

// A list parameter left out means "all"; present but empty means "none" (an explicit empty selection).
const list = <T extends z.ZodType<string>>(item: T) => z.string().max(4000).optional().transform((value, ctx) => {
  if (value === undefined) return undefined
  const parsed = z.array(item).safeParse(value === '' ? [] : value.split(','))
  if (!parsed.success) { ctx.addIssue({ code: 'custom', message: 'Lista inválida' }); return z.NEVER }
  return parsed.data as z.infer<T>[]
})
const instant = z.string().datetime({ offset: true }).transform(value => new Date(value))
const timeZone = z.string().max(64).default('America/Sao_Paulo').refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true } catch { return false } }, 'Fuso horário inválido')
const scopeFilters = { accounts: list(z.string().uuid()), marketplaces: list(z.enum(MARKETPLACE_IDS)) }
const validRange = (from: Date, to: Date) => from < to && to.getTime() - from.getTime() <= MAX_RANGE_DAYS * 86400000
const inPeriod = { message: 'Período inválido' }
const orderShape = { from: instant, to: instant, ...scopeFilters, statuses: list(z.enum(ORDER_STATUSES)), search: z.string().trim().max(64).optional(), timeZone }
const orderFilters = z.object(orderShape).refine(value => validRange(value.from, value.to), inPeriod)
const listQuery = z.object({ ...orderShape, page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }).refine(value => validRange(value.from, value.to), inPeriod)
const metricsQuery = z.object({ from: instant, to: instant, previousFrom: instant, previousTo: instant, ...scopeFilters, timeZone })
  .refine(value => validRange(value.from, value.to) && validRange(value.previousFrom, value.previousTo), inPeriod)
const shippingQuery = z.object({ from: instant, to: instant, ...scopeFilters }).refine(value => validRange(value.from, value.to), inPeriod)

type Row = { snapshot: Prisma.JsonValue; accountId: string }
const snapshotOf = (row: Row, companyId: string) => ({ ...(row.snapshot as object), companyId, accountId: row.accountId }) as ExportOrder & { date: string }

export function registerOrderQueries(app: FastifyInstance, db: PrismaClient, authenticated: any) {
  // Accounts of the company in the active environment, narrowed by the requested accounts and channels.
  async function scope(req: any, reply: FastifyReply, filters: { accounts?: string[]; marketplaces?: string[] }) {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params)
    const member = await db.companyMember.findUnique({ where: { userId_companyId: { userId: req.currentUser.id, companyId: id } } })
    if (!member) { reply.code(404).send({ error: 'Empresa não encontrada.' }); return null }
    const accounts = await db.marketplaceAccount.findMany({ where: { companyId: id, ...activeMarketplaceAccounts() }, select: { id: true, marketplace: true, label: true } })
    const selected = accounts.filter(account => (!filters.accounts || filters.accounts.includes(account.id)) && (!filters.marketplaces || filters.marketplaces.includes(WEB_MARKETPLACE[account.marketplace])))
    reply.header('Cache-Control', 'no-store')
    return { companyId: id, accounts, accountIds: selected.map(account => account.id), imported: () => db.order.count({ where: { accountId: { in: accounts.map(account => account.id) } } }) }
  }
  const ordersWhere = (accountIds: string[], filters: z.infer<typeof orderFilters>): Prisma.OrderWhereInput => ({
    accountId: { in: accountIds }, orderedAt: { gte: filters.from, lt: filters.to },
    ...(filters.statuses ? { status: { in: filters.statuses } } : {}),
    ...(filters.search ? { externalId: { contains: filters.search, mode: 'insensitive' as const } } : {}),
  })
  const newestFirst: Prisma.OrderOrderByWithRelationInput[] = [{ orderedAt: 'desc' }, { externalId: 'desc' }]

  app.get('/companies/:id/orders', { preHandler: authenticated }, async (req: any, reply) => {
    const query = listQuery.parse(req.query)
    const context = await scope(req, reply, query)
    if (!context) return reply
    const where = ordersWhere(context.accountIds, query)
    const [total, rows, imported] = await Promise.all([
      db.order.count({ where }),
      db.order.findMany({ where, orderBy: newestFirst, skip: (query.page - 1) * query.pageSize, take: query.pageSize, select: { snapshot: true, accountId: true } }),
      context.imported(),
    ])
    return { orders: rows.filter(row => row.snapshot).map(row => snapshotOf(row, context.companyId)), total, page: query.page, pageSize: query.pageSize, imported }
  })

  app.get('/companies/:id/orders/metrics', { preHandler: authenticated }, async (req: any, reply) => {
    const query = metricsQuery.parse(req.query)
    const context = await scope(req, reply, query)
    if (!context) return reply
    const load = (from: Date, to: Date) => db.order.findMany({ where: { accountId: { in: context.accountIds }, orderedAt: { gte: from, lt: to } }, select: { snapshot: true, accountId: true } })
      .then(rows => rows.filter(row => row.snapshot).map(row => snapshotOf(row, context.companyId)))
    const [current, previous, imported] = await Promise.all([load(query.from, query.to), load(query.previousFrom, query.previousTo), context.imported()])
    return { ...dashboardMetrics(current, previous, query.marketplaces ?? [...MARKETPLACE_IDS], order => monthKey(new Date(order.date), query.timeZone)), imported }
  })

  app.get('/companies/:id/orders/export', { preHandler: authenticated }, async (req: any, reply) => {
    const query = orderFilters.parse(req.query)
    const context = await scope(req, reply, query)
    if (!context) return reply
    const where = ordersWhere(context.accountIds, query)
    if (await db.order.count({ where }) > EXPORT_LIMIT) return reply.code(413).send({ error: `A exportação aceita até ${EXPORT_LIMIT.toLocaleString('pt-BR')} pedidos. Reduza o período ou use mais filtros.` })
    const names = new Map(context.accounts.map(account => [account.id, account.label]))
    const lines = [csvHeader()]
    for (let skip = 0; ; skip += 2000) {
      const rows = await db.order.findMany({ where, orderBy: newestFirst, skip, take: 2000, select: { snapshot: true, accountId: true } })
      for (const row of rows) if (row.snapshot) lines.push(csvRow(snapshotOf(row, context.companyId), names.get(row.accountId) ?? '', query.timeZone))
      if (rows.length < 2000) break
    }
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="pedidos.csv"').send(lines.join('\r\n') + '\r\n')
  })

  // Counts for the dispatch screen. "To ship": paid, not handed to the carrier and not shipped by the marketplace itself.
  app.get('/companies/:id/shipping/summary', { preHandler: authenticated }, async (req: any, reply) => {
    const query = shippingQuery.parse(req.query)
    const context = await scope(req, reply, query)
    if (!context) return reply
    const views = shippingViews(context.accountIds, query, new Date())
    const [orders, toShip, late, noDeadline, shipped] = await Promise.all([
      db.order.count({ where: { accountId: { in: context.accountIds }, orderedAt: { gte: query.from, lt: query.to } } }),
      db.order.count({ where: views.toShip.where }),
      db.order.count({ where: views.late.where }),
      db.order.count({ where: views.noDeadline.where }),
      db.order.count({ where: views.shipped.where }),
    ])
    return { orders, toShip, late, noDeadline, shipped }
  })

  // The orders behind each dispatch card, most urgent first.
  app.get('/companies/:id/shipping/orders', { preHandler: authenticated }, async (req: any, reply) => {
    const query = shippingListQuery.parse(req.query)
    const context = await scope(req, reply, query)
    if (!context) return reply
    const view = shippingViews(context.accountIds, query, new Date())[query.view]
    const [total, rows] = await Promise.all([
      db.order.count({ where: view.where }),
      db.order.findMany({ where: view.where, orderBy: view.orderBy, skip: (query.page - 1) * query.pageSize, take: query.pageSize, select: { snapshot: true, accountId: true } }),
    ])
    return { orders: rows.filter(row => row.snapshot).map(row => snapshotOf(row, context.companyId)), total, page: query.page, pageSize: query.pageSize }
  })
}

export const SHIPPING_VIEWS = ['toShip', 'late', 'noDeadline', 'shipped'] as const
const shippingListQuery = z.object({ from: instant, to: instant, ...scopeFilters, view: z.enum(SHIPPING_VIEWS).default('toShip'),
  page: z.coerce.number().int().min(1).max(100000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50) }).refine(value => validRange(value.from, value.to), inPeriod)

/** Dispatch views. "To ship": paid, not handed to the carrier and not shipped by the marketplace itself, whatever the order date. */
export function shippingViews(accountIds: string[], period: { from: Date; to: Date }, now: Date) {
  const accounts = { accountId: { in: accountIds } }
  const awaiting: Prisma.OrderWhereInput = { ...accounts, status: 'paid', shippedAt: null, OR: [{ logisticType: null }, { logisticType: { notIn: MARKETPLACE_FULFILLMENT } }] }
  const urgent: Prisma.OrderOrderByWithRelationInput[] = [{ shipBy: { sort: 'asc', nulls: 'last' } }, { orderedAt: 'asc' }, { externalId: 'asc' }]
  return {
    toShip: { where: awaiting, orderBy: urgent },
    late: { where: { ...awaiting, shipBy: { lt: now } }, orderBy: urgent },
    noDeadline: { where: { ...awaiting, shipBy: null }, orderBy: [{ orderedAt: 'asc' }, { externalId: 'asc' }] as Prisma.OrderOrderByWithRelationInput[] },
    shipped: { where: { ...accounts, shippedAt: { gte: period.from, lt: period.to } }, orderBy: [{ shippedAt: 'desc' }, { externalId: 'desc' }] as Prisma.OrderOrderByWithRelationInput[] },
  } satisfies Record<typeof SHIPPING_VIEWS[number], { where: Prisma.OrderWhereInput; orderBy: Prisma.OrderOrderByWithRelationInput[] }>
}
