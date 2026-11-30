import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { pathToFileURL } from 'node:url'
import { vault } from './mercadolivre.js'
import { SIMULATED_LABEL, SIMULATED_SELLER_ID, simulationEnabled } from './mercadolivre-simulator.js'

class SimulationError extends Error {}

// Adds the simulated Mercado Livre account to the company that owns the given real account. Stage only.
export async function createSimulatedMercadoLivreAccount(db: PrismaClient, nickname: string | undefined) {
  if (!simulationEnabled()) throw new SimulationError('A conta simulada do Mercado Livre só pode ser criada no stage.')
  if (!nickname || !/^[A-Za-z0-9._-]{1,100}$/.test(nickname)) throw new SimulationError('Informe o apelido da sua conta real do Mercado Livre: --create APELIDO.')
  const owners = await db.marketplaceAccount.findMany({ where: { marketplace: 'MERCADO_LIVRE', environment: 'PRODUCTION', status: 'CONNECTED', label: nickname }, select: { companyId: true }, take: 2 })
  if (owners.length !== 1) throw new SimulationError('Não encontrei exatamente uma conta real do Mercado Livre conectada com esse apelido no stage.')
  const existing = await db.marketplaceAccount.findUnique({ where: { marketplace_externalId_environment: { marketplace: 'MERCADO_LIVRE', externalId: SIMULATED_SELLER_ID, environment: 'SANDBOX' } }, select: { companyId: true, status: true } })
  if (existing) {
    if (existing.companyId !== owners[0].companyId) throw new SimulationError('A conta simulada já pertence a outra empresa do stage.')
    return { state: 'already_exists', label: SIMULATED_LABEL, message: 'A conta simulada já existe nesta empresa. A rotina automática continua importando os pedidos simulados.' }
  }
  // The simulator ignores the token; it is sealed only to satisfy the import contract and never expires.
  const tokenCipher = vault(process.env.TOKEN_ENCRYPTION_KEY ?? '').seal(JSON.stringify({ accessToken: 'simulado', refreshToken: 'simulado' }))
  await db.marketplaceAccount.create({ data: { companyId: owners[0].companyId, marketplace: 'MERCADO_LIVRE', environment: 'SANDBOX', externalId: SIMULATED_SELLER_ID, label: SIMULATED_LABEL, status: 'CONNECTED', nextSyncAt: new Date(),
    credentials: { create: { tokenCipher, expiresAt: new Date('2099-01-01T00:00:00Z') } } } })
  return { state: 'created', label: SIMULATED_LABEL, message: 'Conta simulada criada. A rotina automática importará cerca de 120 dias de pedidos simulados em até 5 minutos.' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--create') { console.error('Use --create APELIDO_DA_CONTA_REAL.'); process.exitCode = 1 }
  else {
    const db = new PrismaClient()
    try { console.log(JSON.stringify(await createSimulatedMercadoLivreAccount(db, process.argv[3]), null, 2)) }
    catch (error) { console.error(JSON.stringify({ error: error instanceof SimulationError ? error.message : 'Não foi possível criar a conta simulada.' }, null, 2)); process.exitCode = 1 }
    finally { await db.$disconnect() }
  }
}
