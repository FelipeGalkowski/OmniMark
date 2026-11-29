import type { FastifyInstance } from 'fastify'

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

// Every state-changing request must come from the configured panel origin.
// SameSite=Lax alone does not cover sibling subdomains (e.g. teste.* and app.*).
export function registerOriginGuard(app: FastifyInstance, origin: string) {
  app.addHook('onRequest', async (req, reply) => {
    if (safeMethods.has(req.method)) return
    if (req.headers.origin !== origin) {
      reply.header('Cache-Control', 'no-store')
      return reply.code(403).send({ error: 'Origem não permitida.' })
    }
  })
}
