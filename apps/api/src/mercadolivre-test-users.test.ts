import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createMercadoLivreTestUsers } from './mercadolivre-test-users.js'
import { vault } from './mercadolivre.js'

const key = 'cd'.repeat(32)
function database(expiresIn = 3600_000) {
  const account = { label: 'GALKOWSKIFE', credentials: { tokenCipher: vault(key).seal(JSON.stringify({ accessToken: 'APP_USR-private-access', refreshToken: 'private-refresh' })), expiresAt: new Date(Date.now() + expiresIn) } }
  return { marketplaceAccount: { findMany: vi.fn(async () => [account]) } } as any
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const user = (id: number) => ({ id, nickname: `TESTUSER${id}`, password: `pw-${id}`, site_status: 'active' })
const noPause = async () => {}
beforeEach(() => { vi.stubEnv('WEB_ORIGIN', 'https://teste.omnimark.tech'); vi.stubEnv('TOKEN_ENCRYPTION_KEY', key) })
afterEach(() => vi.unstubAllEnvs())

it('refuses to run outside stage without reading accounts or calling the provider', async () => {
  vi.stubEnv('WEB_ORIGIN', 'https://omnimark.tech')
  const db = database(), request = vi.fn()
  await expect(createMercadoLivreTestUsers(db, request, noPause)).rejects.toThrow('stage')
  expect(db.marketplaceAccount.findMany).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})
it('ignores already connected test accounts when picking the real owner', async () => {
  const db = database(), request = vi.fn(async () => json(user(1), 201))
  await createMercadoLivreTestUsers(db, request, noPause)
  expect(db.marketplaceAccount.findMany.mock.calls[0][0].where).toMatchObject({ NOT: { label: { startsWith: 'TEST' } }, status: 'CONNECTED' })
})
it('asks for the nickname when several real accounts are connected on the shared stage', async () => {
  const db = database(), request = vi.fn()
  const [account] = await db.marketplaceAccount.findMany()
  db.marketplaceAccount.findMany.mockResolvedValueOnce([account, { ...account, label: 'OTHERSELLER' }])
  await expect(createMercadoLivreTestUsers(db, request, noPause)).rejects.toThrow('--users APELIDO')
  expect(request).not.toHaveBeenCalled()
})
it('selects the owner account by nickname and rejects malformed nicknames', async () => {
  const db = database(), request = vi.fn(async () => json(user(1), 201))
  await createMercadoLivreTestUsers(db, request, noPause, 'GALKOWSKIFE')
  expect(db.marketplaceAccount.findMany.mock.calls[0][0].where).toMatchObject({ label: 'GALKOWSKIFE' })
  await expect(createMercadoLivreTestUsers(db, request, noPause, 'x" OR 1=1')).rejects.toThrow('Apelido')
})
it('creates one seller and one buyer for Brazil with the owner authorization', async () => {
  let id = 0
  const request = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => json(user(++id), 201))
  const result = await createMercadoLivreTestUsers(database(), request, noPause)
  expect(result).toMatchObject({ state: 'created', users: [{ role: 'vendedor', nickname: 'TESTUSER1' }, { role: 'comprador', nickname: 'TESTUSER2' }] })
  expect(request).toHaveBeenCalledTimes(2)
  const [url, init] = request.mock.calls[0] as [string, RequestInit]
  expect(url).toBe('https://api.mercadolibre.com/users/test_user')
  expect(JSON.parse(String(init.body))).toEqual({ site_id: 'MLB' })
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer APP_USR-private-access')
  expect(JSON.stringify(result)).not.toContain('private')
})
it('stops on the first refusal without retrying and without echoing the token', async () => {
  const request = vi.fn(async () => json({ message: 'invalid token APP_USR-private-access', error: 'forbidden' }, 403))
  await expect(createMercadoLivreTestUsers(database(), request, noPause)).rejects.toMatchObject({ diagnostic: { providerStatus: 403 } })
  expect(request).toHaveBeenCalledOnce()
  const error = await createMercadoLivreTestUsers(database(), request, noPause).catch(e => e)
  expect(JSON.stringify(error.diagnostic)).not.toContain('private-access')
})
it('keeps the created seller when only the buyer fails', async () => {
  const request = vi.fn().mockResolvedValueOnce(json(user(1), 201)).mockResolvedValueOnce(json({ message: 'limit reached' }, 400))
  const result = await createMercadoLivreTestUsers(database(), request, noPause)
  expect(result).toMatchObject({ state: 'partial', users: [{ role: 'vendedor', nickname: 'TESTUSER1' }], failure: { providerStatus: 400 } })
  expect(request).toHaveBeenCalledTimes(2)
})
it('waits for the automatic renewal instead of using a token about to expire', async () => {
  const request = vi.fn()
  await expect(createMercadoLivreTestUsers(database(60_000), request, noPause)).rejects.toThrow('renovação')
  expect(request).not.toHaveBeenCalled()
})
