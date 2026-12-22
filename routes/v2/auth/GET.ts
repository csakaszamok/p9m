import { systemCaller } from '../../../services/executor'
import { issueToken, verifyPassword } from '../../../services/registryAuth'
import { grantFor, publicPullOn, type Who } from '../../../services/registryAccess'
import { registryHashOf } from '../../../services/registryPasswords'
import { LoginDownError } from '../../../services/login/client'
import { proveAlso, type Proved } from '../../../services/login/context'
import { publicPullAllowed } from '../../../services/registryScans'
import { sandboxService } from '../../../services/sandbox'
import { rawNameOf, sandboxName } from '../../../services/naming'
import { audited } from '../../../services/audit/audited'
import { recordEvent, recordUnauthenticated } from '../../../services/audit/index'
import { auditContext, auditIp } from '../../../services/audit/context'
import { ANONYMOUS } from '../../../services/audit/event'
import type { Actor, Outcome } from '../../../services/audit/event'
import { sandboxOwner } from '../../../services/audit/owner'

const unauthorized = () => Response.json(
  { errors: [{ code: 'UNAUTHORIZED', message: 'invalid credentials' }] },
  { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="p9m"' } },
)

/**
 * Who the Basic credentials are: the admin token, a p9m token (any user name), or a sandbox's registry password; and,
 * made only when an event is recorded, the actor for the audit log. Refused: the user name only when it is a registry
 * user, else anonymous (a client may put a token in the user field). The login service down: a registry password still
 * works; anything else could be a good one, so it is LoginDownError and no refusal.
 */
async function whoIs(authHeader: string): Promise<{ who: Who | null; actor: () => Actor }> {
  const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  if (i === -1) return { who: null, actor: () => ANONYMOUS }
  const user = decoded.slice(0, i), password = decoded.slice(i + 1)
  const isToken = password.startsWith('p9m_')
  let proved: Proved | null = null
  let down: LoginDownError | null = null
  try { proved = await proveAlso({ authorization: `Bearer ${password}` }) } catch (err) {
    if (isToken || !(err instanceof LoginDownError)) throw err
    down = err
  }
  const p = proved?.principal
  if (p?.via === 'admin-token') return { who: { kind: 'admin' }, actor: () => ({ sub: 'admin', role: 'admin', via: 'admin-token' }) }
  const refused = (via: 'token' | 'registry-password') => (): Actor => registryHashOf(user) ? { sub: user, via } : ANONYMOUS
  if (isToken) {
    if (!p || p.creator) return { who: null, actor: refused('token') } // a creator token is no registry credential
    const actor = (): Actor => ({ sub: p.sub, role: 'user', via: 'token', ...(p.tokenId ? { token_id: p.tokenId } : {}), ...(p.sandbox ? { scope: p.sandbox } : {}) })
    return { who: p.sandbox ? { kind: 'sandbox', raw: rawNameOf(p.sandbox) ?? p.sandbox } : { kind: 'owner', owner: p.sub }, actor }
  }
  const hash = registryHashOf(user)
  const good = !!hash && await verifyPassword(password, hash)
  if (!good && down) throw down
  if (!good) return { who: null, actor: refused('registry-password') }
  const sandbox = sandboxName(user)
  return { who: { kind: 'sandbox', raw: user }, actor: () => ({ sub: sandboxOwner(sandbox) ?? user, via: 'registry-password', scope: sandbox }) }
}

/** The audit log: never awaited. */
function record(req: Request, action: string, outcome: Outcome, status: number, actor: () => Actor, repository?: string): void {
  try {
    const ctx = auditContext()
    const ip = auditIp(req)
    const event = {
      action, outcome, status, channel: ctx?.channel ?? 'api', actor: actor(),
      ...(ip ? { ip: ip.slice(0, 100) } : {}),
      ...(repository ? { detail: { repository: repository.slice(0, 512) } } : {}),
    }
    // A refused login can come from anyone: limited per address
    if (outcome === 'ok') void recordEvent(event)
    else recordUnauthenticated(event)
  } catch { /* never mind */ }
}

/** The registry's token endpoint: tokens, registry passwords, or nobody (anonymous pull of scanned images, when on). */
export default audited('GET v2/auth', async (req: Request): Promise<Response> => {
  const url = new URL(req.url)
  const service = url.searchParams.get('service') ?? ''
  const scope = url.searchParams.getAll('scope').join(' ')
  const auth = req.headers.get('Authorization') ?? ''
  let who: Who
  let actor = (): Actor => ANONYMOUS
  if (!auth) who = { kind: 'anonymous' }
  else if (!auth.startsWith('Basic ')) { record(req, 'registry.login', 'denied', 401, actor); return unauthorized() }
  else {
    // A wrong password is an error, never a silent anonymous pull
    const found = await whoIs(auth)
    if (!found.who) { record(req, 'registry.login', 'denied', 401, found.actor); return unauthorized() }
    who = found.who
    actor = found.actor
  }
  const sandboxes = who.kind === 'owner' ? await sandboxService.listSandboxStates(systemCaller('access')) : []
  const publicPull = publicPullOn()
  // Anonymous pull per repo: every version scanned and clean, and nothing in the registry p9m has not scanned
  const repos = [...new Set(scope.split(' ').filter(s => s.startsWith('repository:')).map(s => s.split(':')[1]))]
  const clean = new Map(publicPull ? await Promise.all(repos.map(async r => [r, await publicPullAllowed(r)] as const)) : [])
  const access = grantFor(who, scope, {
    publicPull,
    repoIsClean: r => clean.get(r) === true,
    ownedRaw: owner => sandboxes.filter(s => s.owner === owner).map(s => rawNameOf(s.name) ?? s.name),
  })
  const subject = who.kind === 'sandbox' ? who.raw : who.kind === 'owner' ? who.owner : who.kind
  const token = issueToken(subject, service, access)
  // Pull-only tokens are not recorded: several per pull, and a pull changes nothing
  for (const a of access) if (a.type === 'repository' && a.actions.includes('push')) record(req, 'registry.push_token', 'ok', 200, actor, a.name)
  return Response.json({ token, access_token: token })
})
