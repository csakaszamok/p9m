import crypto from 'node:crypto'
import { canAccess, isAdmin } from '../canAccess'
import { concurrency } from '../concurrency'
import { rawNameOf, sandboxName } from '../naming'
import { verifyPassword } from '../passwordHash'
import type { Principal } from '../principal'
import { registryHashOf } from '../registryPasswords'
import { ownerOfSandbox } from '../sandboxPaths'
import { ExecutorError } from './errors'
import type { Handler, OpIn, RegistryUsage } from './ops'
import { registryKey, type RegistryKey } from './registryKey'
import { registryLimit, registryUsage } from './registryUse'
import type { RegistryAccess } from './types'

/**
 * The registry's tokens (registry.token): who gets what, and the signature. A user is believed by their proof only, a
 * sandbox by its password; the web's bare word is good for a pull. So a web that was broken into changes no image.
 * And no push for a sandbox that has as much there as it may (registryUse.ts).
 */

/** A registry bearer token for `subject` granting exactly `access`, for 5 minutes and for this server's registry. sandbox: whose
 * password or limited token it was given for; the registry does not read it, services/appAccess/decide.ts does */
export function issueToken(subject: string, access: RegistryAccess, nowMs = Date.now(), { privateKey, kid }: RegistryKey = registryKey(), sandbox?: string): string {
  const now = Math.floor(nowMs / 1000)
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const signed = `${part({ typ: 'JWT', alg: 'RS256', kid })}.${part({
    iss: 'p9m', sub: subject, aud: `registry.${process.env.HOST_DOMAIN || 'lvh.me'}`,
    exp: now + 300, nbf: now - 10, iat: now, jti: crypto.randomBytes(8).toString('hex'), access, ...(sandbox !== undefined ? { p9m_sandbox: sandbox } : {}),
  })}`
  return `${signed}.${crypto.sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}`
}

/** user: whoever a proof says; sandbox: its password was right; system: nobody the executor knows, only the web's word */
export type Who = { kind: 'user'; p: Principal } | { kind: 'sandbox'; raw: string } | { kind: 'system' }

const ownActions = (who: Who, repo: string, ownerOf: (name: string) => string | null): readonly string[] => {
  if (who.kind === 'system') return ['pull']
  const raw = repo.split('/')[0]
  if (who.kind === 'sandbox') return raw === who.raw ? ['pull', 'push'] : []
  const all = ['pull', 'push', 'delete']
  if (isAdmin(who.p)) return all
  const name = sandboxName(raw), owner = ownerOf(name)
  return owner !== null && canAccess(who.p, owner, name) ? all : []
}

/** What a token may do of what is asked for. `public` is the web's word (the scans are its own): never more than a pull */
export function grantFor(who: Who, asked: Pick<OpIn<'registry.token'>, 'want' | 'catalog' | 'public'>, ownerOf: (name: string) => string | null): RegistryAccess {
  const out: RegistryAccess = []
  for (const { repo, actions } of asked.want) {
    const own = ownActions(who, repo, ownerOf)
    const given = actions.filter(a => own.includes(a) || (a === 'pull' && !!asked.public?.includes(repo)))
    if (given.length) out.push({ type: 'repository', name: repo, actions: given })
  }
  if (asked.catalog && who.kind === 'user' && isAdmin(who.p)) out.push({ type: 'registry', name: 'catalog', actions: ['*'] })
  return out
}

/** Wrong passwords of one sandbox in a minute; after that none is compared until the minute is over */
const WRONG_MAX = 10
const MINUTE_MS = 60_000
/** Different passwords under way for one name, the one being compared too: more are refused. Each holds a place in the web's client (client.ts) */
const WAIT_ONE = 2
/**
 * Comparisons at once, and names that may wait for one (each has one at a time). Names that are no sandbox's have a
 * lane of their own, for anybody can make up as many as they like: they never stand before a sandbox's.
 */
const SANDBOXES = { atOnce: 3, places: 40 }
const NOBODYS = { atOnce: 1, places: 10 }

type Verdict = 'right' | 'password' | 'too many'

/**
 * Whether a sandbox's password is right. Anybody on the internet may ask, so what a wrong one costs is limited; and so
 * that they cannot lock the owner out with it, a password that was right before passes without a comparison, and also
 * while there were too many wrong ones. A name that is no sandbox's gets the answers a sandbox's gets; how long they
 * took may tell it, and nothing is held back to hide that: the names are in the apps' public addresses.
 */
function passwords(o: { hashOf: (user: string) => string | null; verify: (password: string, stored: string) => Promise<boolean>; now: () => number }) {
  const wrongs = new Map<string, { since: number; count: number }>()
  const queues = new Map<string, { run: ReturnType<typeof concurrency>; waiting: number }>()
  // The same password again, while it is compared (a push asks for a few tokens together): one comparison, one place
  const running = new Map<string, Promise<Verdict>>()
  const lane = ({ atOnce, places }: typeof NOBODYS) => ({ run: concurrency(atOnce), places, waiting: 0 })
  const sandboxes = lane(SANDBOXES), nobodys = lane(NOBODYS)
  // Each sandbox's last right password, only as a digest under a key of this process, and the hash it was right for
  const right = new Map<string, { stored: string; digest: Buffer }>()
  const secret = crypto.randomBytes(32)
  const digest = (password: string) => crypto.createHmac('sha256', secret).update(password).digest()
  // For a user that is none: a hash no password has
  const nobodysHash = `${crypto.randomBytes(16).toString('hex')}:${crypto.randomBytes(32).toString('hex')}`

  function known(user: string, password: string): boolean {
    const r = right.get(user)
    if (!r) return false
    if (r.stored !== o.hashOf(user)) { right.delete(user); return false }
    return crypto.timingSafeEqual(r.digest, digest(password))
  }
  function tooMany(user: string): boolean {
    const w = wrongs.get(user)
    if (w && o.now() - w.since >= MINUTE_MS) { wrongs.delete(user); return false }
    return !!w && w.count >= WRONG_MAX
  }
  function wrong(user: string): void {
    // The oldest are first: only names of the last minute stay
    for (const [u, w] of wrongs) { if (o.now() - w.since < MINUTE_MS) break; wrongs.delete(u) }
    const w = wrongs.get(user)
    if (w) w.count++
    else wrongs.set(user, { since: o.now(), count: 1 })
  }
  async function compare(user: string, password: string): Promise<Verdict> {
    // Again: those before it in the queue have changed both
    if (known(user, password)) return 'right'
    if (tooMany(user)) return 'too many'
    const stored = o.hashOf(user)
    // Whoever it is: a made-up name that got another answer here would be known as one
    if (sandboxes.waiting >= sandboxes.places) return 'too many'
    const l = stored === null ? nobodys : sandboxes
    // No place left for a made-up name: it is wrong without a comparison
    if (l.waiting >= l.places) { wrong(user); return 'password' }
    l.waiting++
    let same: boolean
    try { same = await l.run(() => o.verify(password, stored ?? nobodysHash)) } finally { l.waiting-- }
    if (!same || stored === null) { wrong(user); return 'password' }
    // One changed meanwhile was right a moment ago, and is not kept: known() sees another hash
    right.set(user, { stored, digest: digest(password) })
    return 'right'
  }
  async function queued(user: string, password: string): Promise<Verdict> {
    if (tooMany(user)) return 'too many'
    const q = queues.get(user) ?? { run: concurrency(1), waiting: 0 }
    if (q.waiting >= WAIT_ONE) return 'too many'
    queues.set(user, q)
    q.waiting++
    try { return await q.run(() => compare(user, password)) } finally {
      if (--q.waiting === 0) queues.delete(user)
    }
  }
  return async (user: string, password: string): Promise<Verdict> => {
    if (known(user, password)) return 'right'
    const key = `${user} ${digest(password).toString('hex')}`
    let verdict = running.get(key)
    if (!verdict) {
      verdict = queued(user, password).finally(() => { running.delete(key) })
      running.set(key, verdict)
    }
    return verdict
  }
}

export interface TokenDeps {
  ownerOf: (name: string) => string | null
  /** A sandbox's stored hash, by its raw name */
  hashOf: (user: string) => string | null
  verify: (password: string, stored: string) => Promise<boolean>
  /** For the limits, in ms: a clock nobody sets */
  now: () => number
  key: () => RegistryKey
  /** What a sandbox (its raw name) has in the registry, of what it may; null: still being counted */
  usage: (raw: string) => Promise<RegistryUsage | null>
}

/** Not counted where there is no limit */
const usageForPush = async (raw: string): Promise<RegistryUsage | null> => registryLimit().bytes === null ? { used: 0, loose: 0, limit: null, full: null } : registryUsage(raw)

export function createRegistryToken(given: Partial<TokenDeps> = {}): Handler<'registry.token'> {
  const d: TokenDeps = { ownerOf: ownerOfSandbox, hashOf: user => ownerOfSandbox(sandboxName(user)) === null ? null : registryHashOf(user), verify: verifyPassword, now: () => performance.now(), key: registryKey, usage: usageForPush, ...given }
  const check = passwords(d)
  return async (caller, asked) => {
    const token = async (who: Who, subject: string, as: 'admin' | 'owner' | 'sandbox' | 'system', sandbox?: string) => {
      const access = grantFor(who, asked, d.ownerOf)
      // A sandbox that has all it may have pushes nothing more, whoever asks; pulls and deletes go on. Refused, not a
      // token without the push: Docker would say only that access is denied
      const seen = new Set<string>()
      for (const { type, name, actions } of access) {
        const raw = name.split('/')[0]
        if (type !== 'repository' || !actions.includes('push') || seen.has(raw) || d.ownerOf(sandboxName(raw)) === null) continue
        seen.add(raw)
        const usage = await d.usage(raw)
        if (!usage) return { refused: 'counting' as const, repo: name }
        if (usage.full) return { refused: 'full' as const, repo: name, ...usage }
      }
      return { token: issueToken(subject, access, Date.now(), d.key(), sandbox), access, who: as }
    }
    if (caller.role === 'system') {
      // The subject is who the registry names with a push: nobody's, for it pushes nothing
      if (!asked.password) return token({ kind: 'system' }, 'p9m', 'system')
      const { user, password } = asked.password
      const verdict = await check(user, password)
      return verdict === 'right' ? token({ kind: 'sandbox', raw: user }, user, 'sandbox', sandboxName(user)) : { refused: verdict }
    }
    if (asked.password) throw new ExecutorError(400, 'password: not beside a proof')
    // It would pass as its owner
    if (caller.creator) throw new ExecutorError(403, 'a creator token is no registry credential')
    if (caller.sandbox !== undefined) return token({ kind: 'user', p: caller }, rawNameOf(caller.sandbox) ?? caller.sandbox, 'sandbox', caller.sandbox)
    return token({ kind: 'user', p: caller }, caller.sub, isAdmin(caller) ? 'admin' : 'owner')
  }
}
