import { createPublicKey } from 'node:crypto'
import { hubAllowed, isAdminOwner, oidcAdmin, purgatoriumSignInRefusal, sessionRole, subAllowed } from '../allowlist'
import { loginFile } from '../dataPaths'
import type { Check } from '../executor/schema'
import { hubUrl } from '../hub/config'
import { turns } from '../inTurn'
import { adminLoginEnabled, LoginLimiter } from '../loginGuard'
import { beginLogin, finishLogin, LoginError, oidcEnabled, providerName } from '../oidc'
import type { Principal } from '../principal'
import { publicUrl } from '../publicUrl'
import { activeSession, createHubSession, createSession, idleLeft, idleTimeout, readHubSession, renewedSession } from '../session'
import { addSshKey, listSshKeys, removeSshKey, sshKeysOf } from '../sshKeys'
import { addCreatedSandbox, createToken, creatorTokensOf, forgetSandbox, listTokens, replaceCreatorToken, resolveToken, takeToken, tokenIsLive } from '../tokens'
import { userUrl } from '../userHost'
import { checkAdminLogin, isAdminToken } from './adminSecret'
import { createGrants } from './grants'
import { ProofRefused, type LoginApi, type LoginOps, type Site } from './ops'
import { newKeyPair, signKeys, signProof, verifyProof } from './seal'
import { checkSessions, endHubSession, hubSessionIsVoid, sessionIsVoid, voidAll, voidSession } from './sessions'

/**
 * The login service's work, without its socket: who a credential is, and all that makes, lists or ends one. It reads
 * its environment and files at each call. Everything but the password check and the provider's calls is one
 * synchronous step, so two calls at once cannot both use a grant, or overwrite each other's list.
 */

/** How long a replaced creator token still counts in tokens.reach: its key moves to the new token in that time */
const REPLACED_MS = 60_000

// Signed with a key that only this process has: what it says is what signProof was given
const asSigned: Check<Principal> = v => ({ ok: true, value: v as Principal })

/** A token for one sandbox, or for those it made: it must not get its owner's other rights out of here */
const limited = (p: Principal) => p.sandbox !== undefined || p.creator !== undefined

type Ops = { [K in keyof LoginOps]: (a: LoginOps[K]['in']) => LoginOps[K]['out'] | Promise<LoginOps[K]['out']> }

export function createLoginCore(o: { env?: NodeJS.ProcessEnv; now?: () => number } = {}): LoginApi & {
  proveNow(a: LoginOps['prove']['in']): LoginOps['prove']['out']
  publicPem: string
  scriptProof(): string
} {
  const env = o.env ?? process.env
  const now = o.now ?? Date.now
  checkSessions(env)
  const { privateKey, publicPem } = newKeyPair()
  const publicKey = createPublicKey(publicPem)
  const grants = createGrants(now)
  const limiter = new LoginLimiter(now)
  const inTurn = turns()
  /** Replaced token → the one in its place, and the sandboxes it had */
  const replaced = new Map<string, { by: string; sandboxes: string[]; until: number }>()

  const tokensFile = () => env.ACCESS_TOKENS_FILE ?? loginFile('access-tokens.json', env)
  const keysFile = () => env.SSH_KEYS_FILE ?? loginFile('ssh-keys.json', env)
  const today = () => new Date(now())
  const sign = (p: Principal) => signProof(p, privateKey, now())

  /** Who a proof is for */
  function proved(proof: string): Principal {
    const r = verifyProof(proof, publicKey, asSigned, now())
    if ('refused' in r) throw new ProofRefused(r.refused)
    return r.principal
  }
  /** The same, for what no limited token may do */
  function provedWhole(proof: string): Principal {
    const p = proved(proof)
    if (limited(p)) throw new ProofRefused('limited token')
    return p
  }
  const isAdmin = (p: Principal) => p.role === 'admin' && !limited(p)

  function byToken(token: string): Principal | null {
    if (env.ADMIN_TOKEN && isAdminToken(token, env.ADMIN_TOKEN)) return { sub: 'admin', role: 'admin', via: 'admin-token' }
    const t = resolveToken(token, today(), tokensFile())
    // Taken off OIDC_ALLOWED_DOMAINS / OIDC_ALLOWED_EMAILS: their tokens stop working at once
    if (!t || !subAllowed(t.owner, 'user', env)) return null
    const base = { sub: t.owner, role: 'user' as const, via: 'token' as const, tokenId: t.id }
    if (t.sandbox) return { ...base, sandbox: t.sandbox }
    return t.creator ? { ...base, creator: t.creator } : base
  }

  function proveNow(a: LoginOps['prove']['in']): LoginOps['prove']['out'] {
    const auth = a.authorization ?? ''
    // A wrong token never falls back to the cookie
    if (auth.startsWith('Bearer ')) {
      const principal = byToken(auth.slice(7).trim())
      return principal ? { signedIn: true, proof: sign(principal), principal } : { signedIn: false }
    }
    const s = activeSession(a.session, now(), env)
    if (!s || sessionIsVoid(s, env)) return { signedIn: false }
    // Taken off OIDC_ADMIN_EMAILS: a user again at once
    const role = sessionRole(s.sub, s.role, env)
    if (!subAllowed(s.sub, role, env)) return { signedIn: false }
    const principal: Principal = { sub: s.sub, role, via: 'session' }
    const value = a.renew ? renewedSession(a.session, now(), env) : null
    const active = value ? { ...s, seen: Math.floor(now() / 1000) } : s
    return { signedIn: true, proof: sign(principal), principal, session: { ...(value ? { value } : {}), exp: s.exp, idleLeft: idleLeft(active, now(), env) } }
  }

  /** Where the provider sends the browser back to: ours by the site's name, never an address the web gives */
  const callback = (site: Site) => `${site === 'hub' ? hubUrl(env) : site === 'user' ? userUrl(env) : publicUrl(env)}/auth/callback`

  const ops: Ops = {
    info: () => ({ oidc: oidcEnabled(env), provider: providerName(env), adminLogin: adminLoginEnabled(env), idleTimeout: idleTimeout(env) }),
    prove: proveNow,

    'hub.session': ({ cookie }) => {
      const s = readHubSession(cookie, now(), env)
      if (!s || hubSessionIsVoid(s, env) || !(s.sub === 'admin' || hubAllowed(s.sub, env))) return null
      return { sub: s.sub, name: s.name, iat: s.iat }
    },

    // One at a time: a bcrypt check takes a while, and tries sent together would all pass the limit before one failed
    adminSignIn: ({ user, password, address, site }) => inTurn('admin', async () => {
      if (!adminLoginEnabled(env)) return { ok: false, why: 'off' }
      const waitMs = Math.max(limiter.waitFor(address), limiter.adminWait())
      if (waitMs > 0) return { ok: false, why: 'throttled', waitMs }
      if (!(await checkAdminLogin(user, password, env))) {
        limiter.failed(address, true)
        return { ok: false, why: user === env.ADMIN_USER ? 'bad password' : 'unknown user' }
      }
      limiter.succeeded(address)
      return { ok: true, cookie: site === 'hub' ? createHubSession('admin', null, now(), env) : createSession('admin', 'admin', now(), env) }
    }),

    'oidc.begin': async ({ site }) => {
      if (!oidcEnabled(env)) throw new Error('OIDC is not set up')
      return beginLogin(callback(site), env, now())
    },
    'oidc.finish': async ({ site, query, flow }) => {
      if (!oidcEnabled(env)) return { ok: false, message: 'Sign-in failed, please try again' }
      const url = new URL(callback(site))
      url.search = query
      const refusal = (email: string) => site !== 'hub' ? purgatoriumSignInRefusal(email, env)
        : hubAllowed(email, env) ? null : 'Your account is not allowed to use the Hub.'
      try {
        const { email, name } = await finishLogin(url, flow, refusal, env, now())
        const role = oidcAdmin(email, env) ? 'admin' : 'user'
        return { ok: true, email, name, role, cookie: site === 'hub' ? createHubSession(email, name, now(), env) : createSession(email, role, now(), env) }
      } catch (err) {
        if (err instanceof LoginError) return { ok: false, message: err.message }
        throw err
      }
    },

    signOut: ({ session, hub }) => {
      const sub = session ? voidSession(session, now(), env) : null
      const ofHub = hub ? endHubSession(hub, now(), env) : null
      return { sub: sub ?? ofHub }
    },
    signOutAll: ({ proof }) => {
      if (!isAdmin(proved(proof))) return null
      const at = now()
      voidAll(at, env)
      // Agreed to by a session that is over now: no token comes of it any more
      grants.clear()
      return { at }
    },

    'tokens.list': ({ proof }) => {
      const p = proved(proof)
      const all = listTokens(isAdmin(p) ? undefined : p.sub, tokensFile())
      return limited(p) ? all.filter(t => t.id === p.tokenId) : all
    },
    'tokens.create': ({ proof, name, expiresIn, sandbox }) => createToken(provedWhole(proof).sub, name, expiresIn, today(), sandbox, tokensFile()),
    'tokens.revoke': ({ proof, id }) => {
      const p = proved(proof)
      // A limited token: itself only
      if (limited(p) && p.tokenId !== id) return null
      const t = takeToken(id, isAdmin(p) ? undefined : p.sub, tokensFile())
      return t && { sandboxes: t.sandboxes ?? [] }
    },
    'tokens.reach': ({ sandbox }) => {
      const ids = creatorTokensOf(sandbox, today(), tokensFile())
      // Newest first: a token replaced twice in a minute counts by the one in between. Only as long as the last one
      // reaches the sandbox itself: revoked, or the sandbox gone, takes the old ones with it
      for (const [id, r] of [...replaced].reverse()) if (r.until > now() && ids.has(r.by) && r.sandboxes.includes(sandbox)) ids.add(id)
      return [...ids]
    },
    'tokens.forget': ({ sandbox }) => { forgetSandbox(sandbox, tokensFile()); return null },
    'tokens.addSandbox': ({ proof, tokenId, sandbox }) => {
      const p = proved(proof)
      const t = listTokens(p.sub, tokensFile()).find(r => r.id === tokenId)
      if (!t || t.kind !== 'creator' || (limited(p) && p.tokenId !== tokenId) || !tokenIsLive(tokenId, today(), tokensFile())) return false
      addCreatedSandbox(tokenId, sandbox, tokensFile())
      return true
    },

    'sshKeys.list': ({ proof }) => listSshKeys(provedWhole(proof).sub, keysFile()),
    'sshKeys.add': ({ proof, key, name }) => addSshKey(provedWhole(proof).sub, key, name, today(), keysFile()),
    'sshKeys.remove': ({ proof, id }) => removeSshKey(id, provedWhole(proof).sub, keysFile()),
    'sshKeys.signed': ({ owner }) => signKeys(owner, sshKeysOf(owner, keysFile()).map(k => `${k.line} ${k.name}`), privateKey, now()),

    'grant.make': ({ proof, for: what, owner }) => {
      const p = proved(proof)
      if (limited(p) || (owner !== undefined && (!isAdmin(p) || !owner))) return null
      const code = grants.make({ owner: owner ?? p.sub, for: what })
      return code === null ? null : { code }
    },
    'grant.use': ({ code, replaces, tokenName }) => {
      const g = grants.take(code)
      // Taken off the lists since they agreed: their token would not work, and this answer's proof must not either
      if (!g || !subAllowed(g.owner, 'user', env)) return { ok: false }
      const made = g.for.kind === 'creator'
        ? replaceCreatorToken({ owner: g.owner, sandbox: g.for.sandbox, replaces, name: tokenName }, today(), tokensFile())
        : { ...createToken(g.owner, tokenName ?? `Claude Code init ${today().toISOString().slice(0, 10)}`, '90d', today(), g.for.sandbox, tokensFile()), replaced: null }
      for (const [id, r] of replaced) if (r.until <= now()) replaced.delete(id)
      if (made.replaced) replaced.set(made.replaced.id, { by: made.info.id, sandboxes: made.replaced.sandboxes, until: now() + REPLACED_MS })
      const principal: Principal = {
        sub: g.owner, role: isAdminOwner(g.owner, env) ? 'admin' : 'user', via: 'token', tokenId: made.info.id,
        ...(g.for.kind === 'creator' ? { creator: made.info.sandboxes ?? [] } : { sandbox: g.for.sandbox }),
      }
      return { ok: true, ...made, proof: sign(principal), principal }
    },
  }

  return {
    // async: a refused proof is a rejection, also where the work itself is synchronous
    async call(op, args) { return ops[op](args) },
    proveNow,
    publicPem,
    scriptProof: () => sign({ sub: 'admin', role: 'admin', via: 'admin-token' }),
  }
}
