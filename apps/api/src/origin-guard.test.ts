import Fastify from 'fastify'
import { afterEach, expect, it } from 'vitest'
import { registerOriginGuard } from './origin-guard.js'

const origin = 'https://app.example.test'
let app: ReturnType<typeof Fastify>
afterEach(async () => { await app?.close() })

async function build() {
  app = Fastify()
  registerOriginGuard(app, origin)
  app.get('/read', () => ({ ok: true }))
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE'] as const) app.route({ method, url: '/write', handler: () => ({ ok: true }) })
  return app
}

it.each(['POST', 'PATCH', 'PUT', 'DELETE'] as const)('rejects %s without the configured origin', async method => {
  await build()
  for (const headers of [{}, { origin: 'https://teste.example.test' }, { origin: 'null' }]) {
    const response = await app.inject({ method, url: '/write', headers })
    expect(response.statusCode).toBe(403)
    expect(response.headers['cache-control']).toBe('no-store')
  }
  expect((await app.inject({ method, url: '/write', headers: { origin } })).statusCode).toBe(200)
})

it('leaves safe methods and provider callbacks untouched', async () => {
  await build()
  expect((await app.inject({ method: 'GET', url: '/read' })).statusCode).toBe(200)
  expect((await app.inject({ method: 'GET', url: '/read', headers: { origin: 'https://provider.test' } })).statusCode).toBe(200)
})
