// Public measurement IDs, one GA4 property per environment so production data stays separate.
// Production stays disabled until its own property exists and the privacy policy covers it.
export const MEASUREMENT_IDS: Record<string, string> = {
  'teste.omnimark.tech': 'G-9Y6DVJWVG3',
}
export const MEASUREMENT_ID = MEASUREMENT_IDS['teste.omnimark.tech']
const measurementId = () => MEASUREMENT_IDS[window.location.hostname] ?? ''
export const CONSENT_KEY = 'omnimark_analytics_consent_v1'
export type Consent = 'granted' | 'denied'
export const SCREENS = {
  login: 'Entrar', signup: 'Cadastro', forgot: 'Recuperar senha', verify: 'Confirmar e-mail',
  overview: 'Visão Geral', orders: 'Pedidos', shipping: 'Expedição', accounts: 'Contas', myaccount: 'Minha conta', onboarding: 'Criar empresa',
} as const
export type Screen = keyof typeof SCREENS

declare global {
  interface Window { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void }
}

let consent: Consent | null = readConsent()
let initialized = false
let currentScreen: Screen | null = null
let lastScreen: Screen | null = null
const consentListeners = new Set<(value: Consent | null) => void>()
export function analyticsAvailable() { return !!measurementId() }
function storedConsent(): Consent | null | undefined {
  try { const value = localStorage.getItem(CONSENT_KEY); return value === 'granted' || value === 'denied' ? value : null }
  catch { return undefined }
}
export function readConsent(): Consent | null {
  return storedConsent() ?? null
}
function syncConsent() {
  const value = storedConsent()
  if (value !== undefined && value !== consent) applyConsent(value)
}
export function subscribeAnalyticsConsent(listener: (value: Consent | null) => void) {
  consentListeners.add(listener)
  const onStorage = (event: StorageEvent) => { if (event.key === CONSENT_KEY || event.key === null) syncConsent() }
  window.addEventListener('storage', onStorage)
  syncConsent()
  return () => { consentListeners.delete(listener); window.removeEventListener('storage', onStorage) }
}
function initialize() {
  if (initialized || !analyticsAvailable() || consent !== 'granted') return
  initialized = true
  const id = measurementId()
  ;(window as unknown as Record<string, unknown>)[`ga-disable-${id}`] = false
  window.dataLayer = window.dataLayer || []
  window.gtag = function () { window.dataLayer!.push(arguments) }
  window.gtag('consent', 'default', { analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' })
  window.gtag('js', new Date())
  window.gtag('config', id, {
    send_page_view: false, page_location: `${window.location.origin}/`, page_referrer: '', page_title: 'OmniMark',
    allow_google_signals: false, allow_ad_personalization_signals: false,
    cookie_domain: 'none', cookie_expires: 60 * 60 * 24 * 365,
  })
  const script = document.createElement('script')
  script.id = 'omnimark-google-analytics'
  script.async = true
  script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`
  document.head.appendChild(script)
}
export function trackScreen(screen: Screen) {
  currentScreen = screen
  syncConsent()
  if (consent !== 'granted' || !analyticsAvailable()) return
  initialize()
  if (lastScreen === screen) return
  window.gtag?.('set', { page_location: `${window.location.origin}/${screen}`, page_title: SCREENS[screen], page_referrer: '' })
  window.gtag?.('event', 'page_view', { page_location: `${window.location.origin}/${screen}`, page_title: SCREENS[screen], page_referrer: '' })
  lastScreen = screen
}
type ConnectableMarketplace = 'mercadolivre' | 'magalu' | 'shopee'
// Only fixed, non-identifying values: never names, e-mails, ids, amounts or provider messages.
export type AnalyticsEvents = {
  login: undefined
  demo_start: undefined
  sign_up: { method: 'email' }
  email_verified: undefined
  company_create: { first_company: 'yes' | 'no' }
  marketplace_connect_start: { marketplace: ConnectableMarketplace }
  marketplace_connected: { marketplace: ConnectableMarketplace }
  marketplace_connect_failed: { marketplace: ConnectableMarketplace; stage: 'authorize' | 'complete' }
  account_disconnect: { marketplace: 'mercadolivre' | 'magalu' | 'shopee' | 'amazon' }
  filter_change: { screen: 'overview' | 'orders' | 'shipping'; filter: 'date_range' | 'marketplace' | 'account' | 'status' | 'search' | 'clear' }
}
export function trackEvent<E extends keyof AnalyticsEvents>(event: E, ...params: AnalyticsEvents[E] extends undefined ? [] : [AnalyticsEvents[E]]) {
  syncConsent()
  if (consent !== 'granted' || !analyticsAvailable()) return
  initialize()
  window.gtag?.('event', event, params[0] ?? {})
}
export function setAnalyticsConsent(value: Consent) {
  try { localStorage.setItem(CONSENT_KEY, value) } catch { /* Keep the choice for this page when storage is unavailable. */ }
  applyConsent(value)
}
function applyConsent(value: Consent | null) {
  consent = value
  consentListeners.forEach(listener => listener(value))
  if (value === 'granted') {
    if (currentScreen) trackScreen(currentScreen)
  } else if (initialized) {
    const id = measurementId()
    // Stop collection immediately, remove our host-only cookies, then unload the tag.
    ;(window as unknown as Record<string, unknown>)[`ga-disable-${id}`] = true
    for (const item of document.cookie.split(';')) {
      const name = item.trim().split('=')[0]
      if (name === '_ga' || name === `_ga_${id.slice(2)}`) document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`
    }
    window.location.reload()
  }
}
