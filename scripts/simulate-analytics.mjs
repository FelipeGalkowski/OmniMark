// Simulated OmniMark usage for the GA4 stage property (TCC). Every event carries
// data_origin=simulacao so simulated traffic can always be filtered or compared.
// Sends through the GA4 Measurement Protocol; no browser, account or app data is touched.
//
//   node scripts/simulate-analytics.mjs --dry-run            # print the plan only
//   node scripts/simulate-analytics.mjs --validate           # check payloads with Google's validation server
//   GA_API_SECRET=... node scripts/simulate-analytics.mjs    # send (8 new + up to 5 returning visitors)
//
// Options: --new N, --returning N, --days 1..3 (spread over the last days; GA accepts at most 72h), --seed N
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const STAGE_MEASUREMENT_ID = 'G-9Y6DVJWVG3'
export const ORIGIN = 'https://teste.omnimark.tech'
const SCREENS = {
  login: 'Entrar', signup: 'Cadastro', verify: 'Confirmar e-mail', overview: 'Visão Geral', orders: 'Pedidos',
  accounts: 'Contas', myaccount: 'Minha conta', onboarding: 'Criar empresa',
}
const MARKETPLACES = ['mercadolivre', 'magalu', 'shopee']
const LOCATIONS = [
  ['São Paulo', 'BR-SP', 22], ['Rio de Janeiro', 'BR-RJ', 10], ['Belo Horizonte', 'BR-MG', 8], ['Curitiba', 'BR-PR', 8],
  ['Porto Alegre', 'BR-RS', 6], ['Blumenau', 'BR-SC', 6], ['Florianópolis', 'BR-SC', 5], ['Joinville', 'BR-SC', 4],
  ['Salvador', 'BR-BA', 5], ['Recife', 'BR-PE', 5], ['Fortaleza', 'BR-CE', 4], ['Goiânia', 'BR-GO', 4],
  ['Brasília', 'BR-DF', 5], ['Campinas', 'BR-SP', 5], ['Manaus', 'BR-AM', 3],
]
const DEVICES = [
  [{ category: 'desktop', operating_system: 'Windows', browser: 'Chrome', screen_resolution: '1920x1080', brand: 'Microsoft', model: 'Windows PC' }, 34],
  [{ category: 'desktop', operating_system: 'Windows', browser: 'Edge', screen_resolution: '1366x768', brand: 'Microsoft', model: 'Windows PC' }, 10],
  [{ category: 'desktop', operating_system: 'Macintosh', browser: 'Safari', screen_resolution: '1440x900', brand: 'Apple', model: 'Macintosh' }, 8],
  [{ category: 'desktop', operating_system: 'Macintosh', browser: 'Chrome', screen_resolution: '1512x982', brand: 'Apple', model: 'Macintosh' }, 6],
  [{ category: 'mobile', operating_system: 'Android', browser: 'Chrome', screen_resolution: '412x915', brand: 'Samsung', model: 'Galaxy A54' }, 24],
  [{ category: 'mobile', operating_system: 'iOS', browser: 'Safari', screen_resolution: '390x844', brand: 'Apple', model: 'iPhone' }, 14],
  [{ category: 'tablet', operating_system: 'iOS', browser: 'Safari', screen_resolution: '820x1180', brand: 'Apple', model: 'iPad' }, 4],
]

export function random(seed) {
  let state = seed >>> 0
  const next = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return {
    next, chance: p => next() < p, int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: items => items[Math.floor(next() * items.length)],
    weighted: items => { let roll = next() * items.reduce((sum, [, weight]) => sum + weight, 0); for (const [value, weight] of items) if ((roll -= weight) < 0) return value; return items.at(-1)[0] },
  }
}

export function newVisitor(rng, firstSeen) {
  const [city, region_id] = rng.weighted(LOCATIONS.map(([name, region, weight]) => [[name, region], weight]))
  return {
    clientId: `${rng.int(100000000, 2147483647)}.${Math.floor(firstSeen / 1000)}`,
    location: { city, region_id, country_id: 'BR', subcontinent_id: '005', continent_id: '019' },
    device: { ...rng.weighted(DEVICES), language: 'pt-br' },
    registered: false, hasCompany: false, connected: [],
  }
}

// One session as the app would report it: page views and business events in order.
export function session(rng, visitor, returning) {
  const steps = []
  const view = (screen, seconds) => steps.push({ name: 'page_view', screen, seconds })
  const event = (name, params = {}, seconds = 3) => steps.push({ name, params, seconds })
  const connect = () => {
    const marketplace = rng.pick(MARKETPLACES.filter(item => !visitor.connected.includes(item))) ?? rng.pick(MARKETPLACES)
    if (rng.chance(0.08)) return event('marketplace_connect_failed', { marketplace, stage: 'authorize' })
    event('marketplace_connect_start', { marketplace })
    view('accounts', rng.int(4, 15))
    if (rng.chance(0.18)) return event('marketplace_connect_failed', { marketplace, stage: 'complete' })
    event('marketplace_connected', { marketplace })
    if (!visitor.connected.includes(marketplace)) visitor.connected.push(marketplace)
  }
  const browse = () => {
    view('overview', rng.int(15, 120))
    if (rng.chance(0.45)) event('filter_change', { screen: 'overview', filter: rng.weighted([['date_range', 5], ['marketplace', 3], ['account', 2], ['clear', 1]]) }, rng.int(5, 30))
    if (rng.chance(0.6)) {
      view('orders', rng.int(20, 180))
      for (let i = rng.int(0, 3); i > 0; i--) event('filter_change', { screen: 'orders', filter: rng.weighted([['status', 4], ['date_range', 4], ['marketplace', 3], ['search', 3], ['account', 1], ['clear', 1]]) }, rng.int(5, 40))
    }
    if (rng.chance(0.25)) { view('accounts', rng.int(10, 60)); if (visitor.connected.length < 3 && rng.chance(0.3)) connect() }
    if (rng.chance(0.06)) view('myaccount', rng.int(5, 30))
  }

  if (returning && visitor.registered) {
    if (rng.chance(0.55)) { view('login', rng.int(5, 20)); event('login') }
    if (!visitor.hasCompany) {
      view('onboarding', rng.int(10, 60))
      if (!rng.chance(0.7)) return steps
      event('company_create', { first_company: 'yes' }, rng.int(20, 90)); visitor.hasCompany = true
    }
    if (!visitor.connected.length && rng.chance(0.6)) { view('accounts', rng.int(10, 40)); connect() }
    browse()
    return steps
  }

  view('login', rng.int(5, 25))
  if (rng.chance(0.14)) return steps // bounced
  if (rng.chance(0.12)) { event('demo_start'); browse(); return steps }
  if (rng.chance(0.1)) { event('login'); browse(); return steps } // already had an account elsewhere
  view('signup', rng.int(20, 90))
  if (!rng.chance(0.82)) return steps
  event('sign_up', { method: 'email' })
  view('verify', rng.int(20, 120))
  if (!rng.chance(0.88)) return steps
  event('email_verified'); visitor.registered = true
  view('login', rng.int(5, 20)); event('login')
  view('onboarding', rng.int(15, 90))
  if (!rng.chance(0.85)) return steps
  event('company_create', { first_company: 'yes' }, rng.int(20, 90)); visitor.hasCompany = true
  view('overview', rng.int(8, 30))
  view('accounts', rng.int(10, 45))
  if (rng.chance(0.8)) connect()
  if (rng.chance(0.3)) connect()
  browse()
  return steps
}

// Converts steps into Measurement Protocol requests (at most 25 events each).
export function requests(visitor, steps, startMs) {
  const sessionId = String(Math.floor(startMs / 1000))
  let clock = startMs
  const events = steps.map(step => {
    clock += step.seconds * 1000
    const screen = step.screen
    return { name: step.name, params: {
      ...(step.params ?? {}),
      ...(screen ? { page_location: `${ORIGIN}/${screen}`, page_title: SCREENS[screen], page_referrer: '' } : {}),
      session_id: sessionId, engagement_time_msec: step.seconds * 1000, data_origin: 'simulacao',
      timestamp_micros: clock * 1000,
    } }
  }).map(({ name, params }) => { const { timestamp_micros, ...rest } = params; return { name, timestamp_micros, params: rest } })
  const batches = []
  for (let i = 0; i < events.length; i += 25) batches.push({
    client_id: visitor.clientId, user_location: visitor.location, device: visitor.device,
    consent: { ad_user_data: 'DENIED', ad_personalization: 'DENIED' }, events: events.slice(i, i + 25),
  })
  return { batches, endMs: clock }
}

// Business-hours start time (UTC-3) within the last `days` days, never in the future.
export function startTime(rng, now, days) {
  for (;;) {
    const dayOffset = rng.int(0, days - 1)
    const local = new Date(now - dayOffset * 86400_000 - 3 * 3600_000)
    local.setUTCHours(rng.weighted([[8, 3], [9, 6], [10, 8], [11, 7], [13, 6], [14, 8], [15, 8], [16, 7], [17, 5], [19, 3], [20, 4], [21, 3], [22, 1]]), rng.int(0, 59), rng.int(0, 59))
    const start = local.getTime() + 3 * 3600_000
    if (start < now - 15 * 60_000 && start > now - 71 * 3600_000) return start
  }
}

export function plan({ newVisitors, returningVisitors, days, seed, now, pool }) {
  const rng = random(seed)
  const sessions = []
  const returning = [...pool.filter(visitor => visitor.registered)].sort(() => rng.next() - 0.5).slice(0, returningVisitors)
  for (const visitor of returning) sessions.push({ visitor, steps: session(rng, visitor, true), start: startTime(rng, now, days) })
  const created = []
  for (let i = 0; i < newVisitors; i++) {
    const start = startTime(rng, now, days)
    const visitor = newVisitor(rng, start)
    created.push(visitor)
    sessions.push({ visitor, steps: session(rng, visitor, false), start })
  }
  return { sessions: sessions.map(item => ({ ...item, ...requests(item.visitor, item.steps, item.start) })).filter(item => item.endMs < now), created }
}

function option(args, name, fallback, min, max) {
  const index = args.indexOf(name)
  if (index === -1) return fallback
  const value = Number(args[index + 1])
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} deve ser um inteiro entre ${min} e ${max}.`)
  return value
}

async function main(args) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const poolPath = resolve(root, '.runtime', 'ga-simulation-visitors.json')
  const measurementId = process.env.GA_MEASUREMENT_ID ?? STAGE_MEASUREMENT_ID
  const dryRun = args.includes('--dry-run'), validate = args.includes('--validate')
  const secret = process.env.GA_API_SECRET ?? ''
  if (!dryRun && !validate && !secret) throw new Error('Defina GA_API_SECRET (chave do Measurement Protocol) ou use --dry-run / --validate.')
  if (measurementId !== STAGE_MEASUREMENT_ID && !args.includes('--allow-other-property')) throw new Error('Por segurança, o simulador só envia para a propriedade de stage.')
  const pool = JSON.parse(await readFile(poolPath, 'utf8').catch(() => '[]'))
  const result = plan({
    newVisitors: option(args, '--new', 8, 0, 50), returningVisitors: option(args, '--returning', 5, 0, 50),
    days: option(args, '--days', 1, 1, 3), seed: option(args, '--seed', Math.floor(Math.random() * 2 ** 31), 0, 2 ** 31), now: Date.now(), pool,
  })
  const counts = {}
  for (const item of result.sessions) for (const batch of item.batches) for (const event of batch.events) counts[event.name] = (counts[event.name] ?? 0) + 1
  console.log(JSON.stringify({ sessions: result.sessions.length, newVisitors: result.created.length, returning: result.sessions.length - result.created.length, events: counts }, null, 2))
  if (dryRun) return

  const endpoint = validate ? 'https://www.google-analytics.com/debug/mp/collect' : 'https://www.google-analytics.com/mp/collect'
  const url = `${endpoint}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(secret || 'validation-only')}`
  let sent = 0, issues = 0
  for (const item of result.sessions) for (const batch of item.batches) {
    const body = validate ? { ...batch, validation_behavior: 'ENFORCE_RECOMMENDATIONS' } : batch
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) })
    if (!response.ok) throw new Error(`O Google Analytics respondeu HTTP ${response.status}. Envio interrompido após ${sent} lotes.`)
    if (validate) {
      const messages = (await response.json()).validationMessages ?? []
      issues += messages.length
      for (const message of messages) console.error(JSON.stringify(message))
    }
    sent++
  }
  if (validate) { console.log(issues ? `${issues} problema(s) encontrados em ${sent} lotes.` : `Validação sem problemas em ${sent} lotes. Nada foi registrado.`); process.exitCode = issues ? 1 : 0; return }
  // Visitors persist locally so later runs can bring them back (retention and cohorts).
  const byId = new Map(pool.map(visitor => [visitor.clientId, visitor]))
  for (const item of result.sessions) byId.set(item.visitor.clientId, item.visitor)
  await mkdir(dirname(poolPath), { recursive: true })
  await writeFile(poolPath, JSON.stringify([...byId.values()], null, 2))
  console.log(`${sent} lotes enviados. Os dados aparecem em Tempo real em alguns minutos e nos relatórios em até 24-48 h.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
