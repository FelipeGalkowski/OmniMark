import { SyncError, syncAccount } from './order-sync.js'
import { mercadoLivreSimulator, simulationEnabled } from './mercadolivre-simulator.js'
import { syncMagaluAccount } from './magalu-sync.js'
import type { SyncAdapter, SyncExecution } from './sync-contract.js'
import type { PrismaClient } from '@prisma/client'
import { magaluEnvironment } from './magalu-environment.js'
import { syncShopeeAccount } from './shopee-sync.js'
import { shopeeEnvironment } from './shopee-client.js'

// Register Amazon here when its API connector is implemented.
// They inherit first import, periodic scheduling, reservations and retries.
export const orderSyncAdapters: SyncAdapter[] = [
  { marketplace: 'MERCADO_LIVRE', run: runMercadoLivre },
  { marketplace: 'MAGALU', environment: magaluEnvironment().environment, run: syncMagaluAccount },
  { marketplace: 'SHOPEE', environment: shopeeEnvironment().environment, run: syncShopeeAccount },
]

// Mercado Livre has no sandbox: a SANDBOX account exists only on stage and is answered by the simulated API.
// Real connections always create PRODUCTION accounts, so production never reaches the simulator.
export async function runMercadoLivre(db: PrismaClient, accountId: string, request: typeof fetch, execution: SyncExecution) {
  const account = await db.marketplaceAccount.findUniqueOrThrow({ where: { id: accountId }, select: { environment: true, externalId: true } })
  if (account.environment !== 'SANDBOX') return syncAccount(db, accountId, request, execution)
  if (!simulationEnabled()) throw new SyncError(409, 'Contas simuladas do Mercado Livre só funcionam no stage.')
  return syncAccount(db, accountId, mercadoLivreSimulator(account.externalId), execution)
}
