import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { vault } from './mercadolivre.js'
import { magaluDiagnosticMessage } from './magalu-diagnostic-message.js'

// Mercado Livre has no sandbox: test users live in production and only trade with each other.
// This stage-only utility creates a test seller and a test buyer with the real owner's stored authorization.
class TestUserError extends Error {
  constructor(message: string, public diagnostic?: object) { super(message) }
}
const created = z.object({ id: z.coerce.number().int().positive(), nickname: z.string().min(1).max(100), password: z.string().min(1).max(200),
  site_status: z.string().max(40).optional(), email: z.string().max(200).optional() })

export async function createMercadoLivreTestUsers(db: PrismaClient, request: typeof fetch = fetch, pause: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms)), nickname?: string) {
  if (process.env.WEB_ORIGIN !== 'https://teste.omnimark.tech') throw new TestUserError('A criação de usuários de teste do Mercado Livre só roda no stage.')
  if (nickname !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(nickname)) throw new TestUserError('Apelido inválido.')
  // Stage is shared by every registered user, so the owner account is chosen by nickname when more than one is connected.
  const accounts = await db.marketplaceAccount.findMany({ where: { marketplace: 'MERCADO_LIVRE', environment: 'PRODUCTION', status: 'CONNECTED', NOT: { label: { startsWith: 'TEST' } }, ...(nickname ? { label: nickname } : {}) }, include: { credentials: true }, take: 10 })
  if (!accounts.length) throw new TestUserError(nickname ? 'Nenhuma conta real do Mercado Livre conectada com esse apelido no stage.' : 'Conecte uma conta real do Mercado Livre no stage antes de criar usuários de teste.')
  if (accounts.length > 1) throw new TestUserError(`Há ${accounts.length === 10 ? '10 ou mais' : accounts.length} contas reais do Mercado Livre conectadas no stage. Informe o apelido da sua: --users APELIDO.`)
  const account = accounts[0]
  // Never refreshes here: the automatic sync owns token rotation and renews well before expiry.
  if (!account.credentials || account.credentials.expiresAt.getTime() <= Date.now() + 90000) throw new TestUserError('Aguarde a renovação automática da autorização do Mercado Livre e tente novamente.')
  const { accessToken } = z.object({ accessToken: z.string().min(1) }).parse(JSON.parse(vault(process.env.TOKEN_ENCRYPTION_KEY ?? '').open(account.credentials.tokenCipher)))

  const users: (z.infer<typeof created> & { role: 'vendedor' | 'comprador' })[] = []
  for (const role of ['vendedor', 'comprador'] as const) {
    if (users.length) await pause(1500)
    // Never retried: each call consumes one of the ten test users the account may create.
    const response = await request('https://api.mercadolibre.com/users/test_user', { method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ site_id: 'MLB' }), signal: AbortSignal.timeout(20000) })
    const payload = await response.json().catch(() => null)
    const user = created.safeParse(payload)
    if (!response.ok || !user.success) {
      const diagnostic = { providerStatus: response.status, providerMessage: magaluDiagnosticMessage(payload, [accessToken]) }
      if (!users.length) throw new TestUserError('O Mercado Livre não criou o usuário de teste.', diagnostic)
      return { state: 'partial', users, failure: diagnostic, message: 'Somente o vendedor de teste foi criado. Guarde os dados acima antes de tentar criar o comprador novamente.' }
    }
    users.push({ role, ...user.data })
  }
  return { state: 'created', users,
    message: 'Guarde agora o apelido e a senha de cada usuário: o Mercado Livre não permite recuperá-los. Não compartilhe as senhas. Conecte o vendedor no OmniMark e compre como o comprador.' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--users') { console.error('Use --users [APELIDO] para criar um vendedor e um comprador de teste.'); process.exitCode = 1 }
  else {
    const db = new PrismaClient()
    try { console.log(JSON.stringify(await createMercadoLivreTestUsers(db, fetch, undefined, process.argv[3]), null, 2)) }
    catch (error) { console.error(JSON.stringify(error instanceof TestUserError ? { error: error.message, diagnostic: error.diagnostic } : { error: 'Não foi possível concluir a operação. Nenhuma credencial foi exibida.' }, null, 2)); process.exitCode = 1 }
    finally { await db.$disconnect() }
  }
}
