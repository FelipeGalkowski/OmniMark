// Simulated Mercado Livre API for the stage TCC demonstration. Mercado Livre has no sandbox and refused
// test users, so a SANDBOX account on stage is answered by this in-memory API instead of api.mercadolibre.com.
// The real import code (pagination, shipments, returns, normalization) runs unchanged against it.
export const SIMULATED_SELLER_ID = '900000001'
export const SIMULATED_LABEL = 'Mercado Livre · Simulado'
export const STAGE_ORIGIN = 'https://teste.omnimark.tech'
export const simulationEnabled = () => process.env.WEB_ORIGIN === STAGE_ORIGIN

const DAY = 86400_000, HOUR = 3600_000
const HISTORY_DAYS = 120
const PRODUCTS = [
  { title: 'Fone Bluetooth fictício OmniMark', price: 129.9 },
  { title: 'Capa de celular fictícia OmniMark', price: 39.9 },
  { title: 'Carregador USB-C fictício OmniMark', price: 79.9 },
  { title: 'Smartwatch fictício OmniMark', price: 299.9 },
  { title: 'Mouse sem fio fictício OmniMark', price: 89.9 },
  { title: 'Suporte de notebook fictício OmniMark', price: 119.9 },
  { title: 'Caixa de som fictícia OmniMark', price: 189.9 },
  { title: 'Película de vidro fictícia OmniMark', price: 24.9 },
] as const

function rng(seed: number) {
  let state = seed >>> 0
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const cents = (value: number) => Math.round(value * 100) / 100

type Simulated = {
  id: string; created: number; cancelledAt?: number; paidAt?: number; total: number
  items: { title: string; quantity: number; unit_price: number }[]
  shipping: { cost: number; shippedAt: number; deliveredAt: number } | null
  returnAt?: number; returnDeliveredAt?: number
}

// Orders are derived only from the day number, so every sync sees the same history and new orders appear as time passes.
function day(dayNumber: number): Simulated[] {
  const random = rng(dayNumber * 7919 + 17)
  const weekday = new Date(dayNumber * DAY).getUTCDay()
  const count = Math.floor((weekday === 0 || weekday === 6 ? 2 : 3) + random() * 5)
  const orders: Simulated[] = []
  for (let index = 0; index < count; index++) {
    // Brazilian daytime peak: 09h-23h BRT (12h-02h UTC).
    const created = dayNumber * DAY + 12 * HOUR + Math.floor(random() * 14 * HOUR) + Math.floor(random() * HOUR)
    const lines = random() < 0.8 ? 1 : 2
    const items = Array.from({ length: lines }, () => {
      const product = PRODUCTS[Math.floor(random() * PRODUCTS.length)]
      return { title: product.title, quantity: random() < 0.75 ? 1 : random() < 0.7 ? 2 : 3, unit_price: product.price }
    })
    const total = cents(items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0))
    const cancelled = random() < 0.06
    const unpaid = !cancelled && random() < 0.04
    const shipped = !cancelled && random() < 0.9
    const freeShipping = total >= 79 || random() < 0.3
    const order: Simulated = {
      id: String(2000000000000 + dayNumber * 100 + index), created, total, items,
      ...(cancelled ? { cancelledAt: created + Math.floor((1 + random() * 20) * HOUR) } : {}),
      ...(!cancelled && !unpaid ? { paidAt: created + Math.floor(random() * 20 * 60_000) } : {}),
      shipping: shipped ? { cost: freeShipping ? 0 : cents(12.9 + Math.floor(random() * 4) * 4), shippedAt: created + Math.floor((18 + random() * 30) * HOUR), deliveredAt: created + Math.floor((60 + random() * 120) * HOUR) } : null,
    }
    if (order.shipping && order.paidAt && random() < 0.05) {
      order.returnAt = order.shipping.deliveredAt + Math.floor((1 + random() * 5) * DAY)
      order.returnDeliveredAt = order.returnAt + Math.floor((3 + random() * 6) * DAY)
    }
    orders.push(order)
  }
  return orders
}

function visible(now: number) {
  const today = Math.floor(now / DAY), orders: Simulated[] = []
  for (let dayNumber = today - HISTORY_DAYS; dayNumber <= today; dayNumber++) for (const order of day(dayNumber)) if (order.created <= now) orders.push(order)
  return orders
}
// Order IDs encode their day, so a single order is found without rebuilding the whole history.
function find(id: string, now: number) {
  if (!/^\d{13}$/.test(id)) return undefined
  const order = day(Math.floor((Number(id) - 2000000000000) / 100)).find(candidate => candidate.id === id)
  return order && order.created <= now && order.created >= (Math.floor(now / DAY) - HISTORY_DAYS) * DAY ? order : undefined
}
const reached = (time: number | undefined, now: number) => time !== undefined && time <= now
function lastUpdated(order: Simulated, now: number) {
  const events = [order.created, order.paidAt, order.cancelledAt, order.shipping?.shippedAt, order.shipping?.deliveredAt, order.returnAt, order.returnDeliveredAt]
  return Math.max(...events.filter((time): time is number => reached(time, now)))
}
function remote(order: Simulated, sellerId: string, now: number) {
  const refunded = reached(order.returnDeliveredAt, now) ? order.total : 0
  return {
    id: Number(order.id), seller: { id: Number(sellerId) }, currency_id: 'BRL',
    date_created: new Date(order.created).toISOString(), last_updated: new Date(lastUpdated(order, now)).toISOString(),
    status: reached(order.cancelledAt, now) ? 'cancelled' : reached(order.paidAt, now) ? 'paid' : 'payment_required',
    total_amount: order.total, order_items: order.items.map(item => ({ item: { title: item.title }, quantity: item.quantity, unit_price: item.unit_price })),
    payments: reached(order.paidAt, now) ? [{ id: Number(`3${order.id}`), status: refunded ? 'refunded' : 'approved', date_approved: new Date(order.paidAt!).toISOString(), transaction_amount_refunded: refunded, date_last_modified: new Date(lastUpdated(order, now)).toISOString() }] : [],
    shipping: order.shipping ? { id: Number(`4${order.id}`) } : null,
    tags: order.shipping ? [] : ['no_shipping'],
  }
}
function shipmentStatus(order: Simulated, now: number) {
  if (reached(order.cancelledAt, now)) return 'cancelled'
  if (reached(order.shipping?.deliveredAt, now)) return 'delivered'
  if (reached(order.shipping?.shippedAt, now)) return 'shipped'
  return reached(order.paidAt, now) ? 'ready_to_ship' : 'pending'
}

/** A one-page PDF with plain ASCII lines, enough for a simulated label. */
export function simplePdf(lines: string[]) {
  const text = lines.map((line, index) => `BT /F1 12 Tf 40 ${800 - index * 18} Td (${line.replace(/[^\x20-\x7E]/g, '?').replace(/[()\\]/g, '\\$&')}) Tj ET`).join('\n')
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, index) => { const offset = pdf.length; pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; return offset })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  return pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

export function mercadoLivreSimulator(sellerId: string, clock: () => number = Date.now): typeof fetch {
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin !== 'https://api.mercadolibre.com') return respond({ message: 'not_found' }, 404)
    let now = clock()
    if (url.pathname === '/orders/search') {
      if (url.searchParams.get('seller') !== sellerId) return respond({ message: 'caller.id does not match seller' }, 403)
      const field = url.searchParams.has('order.date_last_updated.from') ? 'date_last_updated' : 'date_created'
      const from = Date.parse(url.searchParams.get(`order.${field}.from`) ?? ''), to = Date.parse(url.searchParams.get(`order.${field}.to`) ?? '')
      const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 50)
      if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 51) return respond({ message: 'invalid date or paging' }, 400)
      // Answer every page as of the window end so pagination stays consistent while simulated time moves on.
      now = Math.min(now, to)
      const cancelled = url.searchParams.get('order.status') === 'cancelled'
      const matches = visible(now).map(order => remote(order, sellerId, now))
        .filter(order => (order.status === 'cancelled') === cancelled)
        .filter(order => { const time = Date.parse(field === 'date_created' ? order.date_created : order.last_updated); return time >= from && time <= to })
        .sort((a, b) => Date.parse(b.date_created) - Date.parse(a.date_created))
      return respond({ results: matches.slice(offset, offset + limit), paging: { total: matches.length, offset, limit } })
    }
    const shipment = url.pathname.match(/^\/shipments\/4(\d+)(\/costs|\/orders|\/sla|\/history)?$/)
    if (shipment) {
      const order = find(shipment[1], now)
      if (!order?.shipping) return respond({ message: 'shipment not found' }, 404)
      if (shipment[2] === '/costs') return respond({ receiver: { cost: order.shipping.cost } })
      if (shipment[2] === '/orders') return respond([{ order_id: Number(order.id) }])
      // Dispatch deadline: two days after payment, as the /sla resource reports for pending shipments.
      if (shipment[2] === '/sla') return order.paidAt === undefined ? respond({ message: 'sla not found' }, 404)
        : respond({ status: now > order.paidAt + 2 * DAY ? 'delayed' : 'on_time', expected_date: new Date(order.paidAt + 2 * DAY).toISOString() })
      if (shipment[2] === '/history') return respond([
        [order.paidAt, 'ready_to_ship', 'ready_to_print'], [order.shipping.shippedAt, 'shipped', null], [order.shipping.deliveredAt, 'delivered', null], [order.cancelledAt, 'cancelled', null],
      ].filter(([time]) => reached(time as number | undefined, now)).map(([time, status, substatus]) => ({ status, substatus, date: new Date(time as number).toISOString() })))
      const status = shipmentStatus(order, now)
      return respond({ id: Number(`4${order.id}`), status, substatus: status === 'ready_to_ship' ? 'ready_to_print' : null, logistic: { mode: 'me2', type: 'drop_off' } })
    }
    // Labels as /shipment_labels documents them: up to 50 ready_to_ship shipments per call, PDF or ZPL.
    if (url.pathname === '/shipment_labels') {
      const ids = (url.searchParams.get('shipment_ids') ?? '').split(',').filter(Boolean)
      const format = url.searchParams.get('response_type')
      if (!ids.length || ids.length > 50) return respond({ error: 'shipment_ids', message: 'Labels limit exceeded' }, 400)
      if (format !== 'pdf' && format !== 'zpl2') return respond({ error: 'bad_request', message: 'invalid response_type' }, 400)
      for (const id of ids) {
        const order = /^4\d{13}$/.test(id) ? find(id.slice(1), now) : undefined
        if (!order?.shipping) return respond({ message: 'Missing a valid shipment id value' }, 404)
        if (shipmentStatus(order, now) !== 'ready_to_ship') return respond({ error: 'not_printable_status', message: 'Invalid status for printing labels' }, 400)
      }
      const lines = ['ETIQUETA SIMULADA - NAO E UMA ETIQUETA REAL', ...ids.map(id => `Envio ${id}`)]
      return format === 'zpl2'
        ? new Response(ids.map(id => `^XA^FO50,50^ADN,36,20^FDETIQUETA SIMULADA ${id}^FS^XZ`).join('\n'), { headers: { 'Content-Type': 'text/plain' } })
        : new Response(simplePdf(lines), { headers: { 'Content-Type': 'application/pdf' } })
    }
    if (url.pathname === '/post-purchase/v1/claims/search') {
      const order = find(url.searchParams.get('order_id') ?? '', now)
      const data = order && reached(order.returnAt, now) ? [{ id: Number(`5${order.id}`), type: 'return', related_entities: ['return'], players: [{ type: 'complainant', user_id: 1 }, { type: 'seller', user_id: Number(sellerId) }] }] : []
      return respond({ paging: { total: data.length, offset: 0, limit: 30 }, data })
    }
    const claim = url.pathname.match(/^\/post-purchase\/v2\/claims\/5(\d+)\/returns$/)
    if (claim) {
      const order = find(claim[1], now)
      if (!order || !reached(order.returnAt, now)) return respond({ message: 'return not found' }, 404)
      return respond({ id: Number(`6${order.id}`), status: reached(order.returnDeliveredAt, now) ? 'delivered' : 'shipped' })
    }
    return respond({ message: 'not_found' }, 404)
  }) as typeof fetch
}
