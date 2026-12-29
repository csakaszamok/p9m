import { setTimeout as delay } from 'node:timers/promises'
import { executor, systemCaller } from '../../../services/executor'
import type { OpIn, OpOut } from '../../../services/executor/ops'
import { publicPullOn } from '../../../services/registryAccess'
import { proveAlso, type Proved } from '../../../services/login/context'
import { publicPullAllowed } from '../../../services/registryScans'
import type { Principal } from '../../../services/principal'
import { formatBytes } from '../../../services/resources'
import { PASSWORD_MAX, RAW_NAME, REPO_MAX, REPO_NAME, REPOS_MAX, sandboxName } from '../../../services/naming'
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

const tooMany = () => Response.json(
  { errors: [{ code: 'TOOMANYREQUESTS', message: 'too many wrong passwords for this sandbox: try again in a minute' }] },
  { status: 429, headers: { 'Retry-After': '60' } },
)

type Full = Extract<OpOut<'registry.token'>, { refused: 'full' }>
/** 413 and not 403: where Docker shows only the status (the containerd image store), that says what is wrong too */
function full({ repo, used, loose, limit, full: what }: Full): Response {
  const raw = repo.split('/')[0]
  const message = what === 'images'
    ? `the images of ${raw} take ${formatBytes(used)} of the registry, and ${formatBytes(limit!)} is the most they may (SANDBOX_REGISTRY): delete versions you do not need, then push again`
    : `${raw} has too much in the registry that is in none of its images any more${loose ? ` (${formatBytes(loose)}, deleted, replaced or never finished)` : ''}: the weekly cleaning takes it, push again after that`
  return Response.json({ errors: [{ code: 'DENIED', message }] }, { status: 413 })
}

const counting = (repo: string) => Response.json(
  { errors: [{ code: 'UNAVAILABLE', message: `what ${repo.split('/')[0]} has in the registry is still being counted: push again in a minute` }] },
  { status: 503, headers: { 'Retry-After': '60' } },
)

type Want = OpIn<'registry.token'>['want']
type Asked = Pick<OpIn<'registry.token'>, 'want' | 'catalog' | 'public'>
type Token = Exclude<OpOut<'registry.token'>, { refused: string }>

/** What a Docker client asks for: "repository:shop/todo:pull,push registry:catalog:*". Never a delete: that is the console's */
function parseScope(scope: string): { want: Want; catalog: boolean } {
  const want = new Map<string, Set<'pull' | 'push'>>()
  let catalog = false
  for (const s of scope.split(' ').filter(Boolean)) {
    const [type, name, ...rest] = s.split(':')
    if (type === 'registry' && name === 'catalog' && rest.length) catalog = true
    if (type !== 'repository' || !name || name.length > REPO_MAX || !REPO_NAME.test(name)) continue
    const actions = rest.join(':').split(',').filter(a => a === 'pull' || a === 'push')
    if (actions.length) want.set(name, new Set([...want.get(name) ?? [], ...actions]))
  }
  return { want: [...want].map(([repo, actions]) => ({ repo, actions: [...actions] })), catalog }
}

/** Refused: the user name only when it is a sandbox's, else anonymous (a client may put a token in the user field) */
const refusedActor = (user: string, via: 'token' | 'registry-password') => (): Actor =>
  RAW_NAME.test(user) && sandboxOwner(sandboxName(user)) !== undefined ? { sub: user, via } : ANONYMOUS

/** Under the 15 s that a push of Docker waits for its token */
const COUNTED_MS = 10_000, AGAIN_MS = 1000
/** Nothing holds a place at the executor while a sandbox's images are counted for its first push: it is asked again */
async function untilCounted(ask: () => Promise<OpOut<'registry.token'>>, signal: AbortSignal): Promise<OpOut<'registry.token'>> {
  const until = Date.now() + COUNTED_MS
  for (;;) {
    const out = await ask()
    if (!('refused' in out) || out.refused !== 'counting' || Date.now() >= until) return out
    await delay(AGAIN_MS, undefined, { signal })
  }
}

type Found = { token: Token; actor: () => Actor } | { full: Full; actor: () => Actor } | { counting: string } | { refused: 'password' | 'too many'; actor: () => Actor }

/**
 * A token for Basic credentials: the admin token or a p9m token (any user name), whose proof the executor checks, or a
 * sandbox's registry password, which only the executor can; and, made only when an event is recorded, the actor for the
 * audit log. The login service down or broken: a registry password still works; anything else could be a good one, so
 * its error goes on and it is no refusal. The signal: a client that goes away frees its place at the executor.
 */
async function tokenFor(authHeader: string, asked: Asked, signal: AbortSignal): Promise<Found> {
  const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  if (i === -1) return { refused: 'password', actor: () => ANONYMOUS }
  const user = decoded.slice(0, i), password = decoded.slice(i + 1)
  const isToken = password.startsWith('p9m_')
  let proved: Proved | null = null
  let failed: { err: unknown } | null = null
  // Without a certificate: what this gives counts at the registry alone, and with the switch on that asks for one
  // (consoleTls.ts). Here Docker often shows none: its certificates are per host
  try { proved = await proveAlso({ authorization: `Bearer ${password}`, bare: true }) } catch (err) {
    if (isToken) throw err
    failed = { err }
  }
  const p = proved?.principal
  if (p && !p.creator) {
    const out = await untilCounted(() => executor().call(p, 'registry.token', asked, { signal }), signal)
    const actor = () => actorOf(p)
    if (!('refused' in out)) return { token: out, actor }
    if (out.refused === 'counting') return { counting: out.repo }
    return out.refused === 'full' ? { full: out, actor } : { refused: out.refused, actor }
  }
  if (isToken) return { refused: 'password', actor: refusedActor(user, 'token') } // a creator token is no registry credential
  const actor = refusedActor(user, 'registry-password')
  // Not of a password's form: not asked, as the executor would refuse the call
  const out = RAW_NAME.test(user) && password.length <= PASSWORD_MAX && !/[\u0000-\u001f\u007f]/.test(password)
    ? await untilCounted(() => executor().call(systemCaller('registry'), 'registry.token', { ...asked, password: { user, password } }, { signal }), signal)
    : { refused: 'password' as const }
  if ('refused' in out && out.refused === 'counting') return { counting: out.repo }
  if ('refused' in out && out.refused !== 'full') {
    if (out.refused === 'password' && failed) throw failed.err
    return { refused: out.refused, actor }
  }
  const sandbox = sandboxName(user)
  const known = (): Actor => ({ sub: sandboxOwner(sandbox) ?? user, via: 'registry-password', scope: sandbox })
  return 'refused' in out ? { full: out, actor: known } : { token: out, actor: known }
}

const actorOf = (p: Principal): Actor => p.via === 'admin-token' ? { sub: 'admin', role: 'admin', via: 'admin-token' }
  : { sub: p.sub, role: 'user', via: 'token', ...(p.tokenId ? { token_id: p.tokenId } : {}), ...(p.sandbox ? { scope: p.sandbox } : {}) }

/** The audit log: never awaited. */
function record(req: Request, action: string, outcome: Outcome, status: number, actor: () => Actor, repository?: string): void {
  try {
    const ctx = auditContext()
    const ip = auditIp(req)
    const event = {
      action, outcome, status, channel: ctx?.channel ?? 'api',
      ...(ip ? { ip: ip.slice(0, 100) } : {}),
      ...(repository ? { detail: { repository: repository.slice(0, 512) } } : {}),
    }
    // A refused login can come from anyone: limited per address, and who it is looked up only for one that is written
    if (outcome !== 'denied') void recordEvent({ ...event, actor: actor() })
    else recordUnauthenticated({ ...event, actor: ANONYMOUS }, () => ({ actor: actor() }))
  } catch { /* never mind */ }
}

/**
 * The registry's token endpoint: tokens, registry passwords, or nobody (anonymous pull of scanned images, when on).
 * The executor signs, and decides what the token may do: this only passes on what is asked for.
 */
export default audited('GET v2/auth', async (req: Request): Promise<Response> => {
  const url = new URL(req.url)
  const { want, catalog } = parseScope(url.searchParams.getAll('scope').join(' '))
  if (want.length > REPOS_MAX) return Response.json({ errors: [{ code: 'DENIED', message: `more than ${REPOS_MAX} repositories in one sign-in` }] }, { status: 400 })
  const auth = req.headers.get('Authorization') ?? ''
  if (auth && !auth.startsWith('Basic ')) { record(req, 'registry.login', 'denied', 401, () => ANONYMOUS); return unauthorized() }
  // Anonymous pull per repo: every version scanned and clean, and nothing in the registry p9m has not scanned
  const pulled = publicPullOn() ? want.filter(w => w.actions.includes('pull')).map(w => w.repo) : []
  const clean = await Promise.all(pulled.map(r => publicPullAllowed(r)))
  const isPublic = pulled.filter((_, i) => clean[i])
  if (!auth) {
    // The executor lets the web pull anything, for its scans: what nobody signed in for is these only
    const out = await executor().call(systemCaller('registry'), 'registry.token', { want: isPublic.map(repo => ({ repo, actions: ['pull'] })) }, { signal: req.signal })
    return 'refused' in out ? unauthorized() : answer(out)
  }
  // A wrong password is an error, never a silent anonymous pull
  const found = await tokenFor(auth, { want, public: isPublic, ...(catalog ? { catalog: true } : {}) }, req.signal)
  if ('refused' in found) {
    const many = found.refused === 'too many'
    record(req, 'registry.login', 'denied', many ? 429 : 401, found.actor)
    return many ? tooMany() : unauthorized()
  }
  if ('counting' in found) return counting(found.counting)
  if ('full' in found) {
    record(req, 'registry.push_token', 'failed', 413, found.actor, found.full.repo)
    return full(found.full)
  }
  const { token, actor } = found
  // Pull-only tokens are not recorded: several per pull, and a pull changes nothing
  for (const a of token.access) if (a.type === 'repository' && a.actions.includes('push')) record(req, 'registry.push_token', 'ok', 200, actor, a.name)
  return answer(token)
})

const answer = ({ token }: Token): Response => Response.json({ token, access_token: token })
