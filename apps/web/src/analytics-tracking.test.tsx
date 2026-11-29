import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { trackEvent, trackScreen } from './analytics'
import Application from './Application'

vi.mock('./analytics', async original => ({ ...(await original<typeof import('./analytics')>()), trackScreen: vi.fn(), trackEvent: vi.fn() }))

const user = { id: 'user-real', name: 'Pessoa de teste', email: 'pessoa@example.invalid' }
function mockFetch(handler: (path: string) => { status?: number; body: unknown } | undefined) {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const result = handler(path) ?? { body: [] }
    return new Response(JSON.stringify(result.body), { status: result.status ?? 200, headers: { 'Content-Type': 'application/json' } })
  }))
}
const session = (path: string) => path === '/api/auth/me' ? { body: { user } }
  : path === '/api/companies' ? { body: [{ id: 'company-real', name: 'Empresa real', role: 'OWNER' }] } : undefined

beforeEach(() => { vi.mocked(trackScreen).mockClear(); vi.mocked(trackEvent).mockClear(); window.history.replaceState(null, '', '/') })

it('does not record the onboarding screen while an existing session loads its companies', async () => {
  mockFetch(session)
  render(<Application />)
  await waitFor(() => expect(trackScreen).toHaveBeenCalledWith('overview'))
  expect(trackScreen).not.toHaveBeenCalledWith('onboarding')
})

it('records the onboarding screen only when the user really has no company', async () => {
  mockFetch(path => path === '/api/companies' ? { body: [] } : session(path))
  render(<Application />)
  await waitFor(() => expect(trackScreen).toHaveBeenCalledWith('onboarding'))
  expect(trackScreen).not.toHaveBeenCalledWith('overview')
})

it('records a completed marketplace connection', async () => {
  window.history.replaceState(null, '', '/#shopee_state=shopee-test')
  mockFetch(path => path === '/api/integrations/shopee/complete' ? { body: { connected: true, companyId: 'company-real' } } : session(path))
  render(<Application />)
  await screen.findByText('Conta conectada ao Shopee. A importação será iniciada automaticamente.')
  expect(trackEvent).toHaveBeenCalledWith('marketplace_connected', { marketplace: 'shopee' })
  expect(trackEvent).not.toHaveBeenCalledWith('marketplace_connect_failed', expect.anything())
})

it('records a failed marketplace connection without the provider message', async () => {
  window.history.replaceState(null, '', '/#ml_state=ml-test')
  mockFetch(path => path === '/api/integrations/mercadolivre/complete' ? { status: 502, body: { error: 'Falha privada do provedor' } } : session(path))
  render(<Application />)
  await waitFor(() => expect(trackEvent).toHaveBeenCalledWith('marketplace_connect_failed', { marketplace: 'mercadolivre', stage: 'complete' }))
  expect(trackEvent).not.toHaveBeenCalledWith('marketplace_connected', expect.anything())
  expect(JSON.stringify(vi.mocked(trackEvent).mock.calls)).not.toContain('privada')
})
