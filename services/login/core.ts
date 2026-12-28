import { createPublicKey } from 'node:crypto'
import { adminLoginEnabled } from '../adminLogin'
import { tcpHost } from '../domains'
import { rawNameOf } from '../naming'
import { hubEnabled } from '../hub/config'
import { hubAllowed, isAdminOwner, oidcAdmin, purgatoriumSignInRefusal, sessionRole, subAllowed } from '../allowlist'
import type { Check } from '../executor/schema'
import { hubUrl } from '../hub/config'
import { turns } from '../inTurn'
import { given, invited as toInvited } from '../invite/answer'
import { LoginLimiter } from '../loginGuard'
import { beginLogin, finishLogin, LoginError, oidcEnabled, providerName } from '../oidc'
import type { Principal } from '../principal'
import { publicUrl } from '../publicUrl'
import { SANDBOX_NAME } from '../sandboxPaths'
import { activeSession, createHubSession, createSession, idleLeft, idleTimeout, readHubSession, renewedSession } from '../session'
import { addSshKey, listSshKeys, removeSshKey, sshKeysOf } from '../sshKeys'
import { addCreatedSandbox, createToken, creatorTokensOf, forgetSandbox, isLiveCreator, listTokens, replaceCreatorToken, resolveToken, takeToken, tokenIsLive } from '../tokens'
import { publicHost, publicTcp } from '../publicPorts'
import { registryHost } from '../uiHost'
import { userUrl } from '../userHost'
import { checkAdminLogin, isAdminToken } from './adminSecret'
import { cancelInvitation, certificateSettings, tooManyOf, forgetSandboxCertificates, checkCertificates, countingCertificate, forgetUses, invitationUses, listCertificates, listInvitations, lookInvitation, makeCertificate, makeInvitation, ownCertificate, programCertificate, requireCertificates, revokeCertificate, shownCertificate, wasStrict, type CertificateScope, type MadeCertificate } from './certificates'
import * as files from './files'
import { createGrants } from './grants'
import type { ForGateway, ForGatewayApi } from './forGateway'
import type { InvitesApi, InvitesOps } from './invites'
import { CallRefused, needsCertificate, ProofRefused, type LoginApi, type LoginOps, type Site } from './ops'
import { CREATOR_MAX, newKeyPair, PROOF_SECONDS, signKeys, signPass, signProof, verifyProof } from './seal'
import { checkSessions, endHubSession, everyoneOutAt, hubSessionIsVoid, sessionIsVoid, voidAll, voidSession } from './sessions'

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

/** As far as a token's limits say; whose the sandbox is, the executor knows */
const reaches = (p: Principal, sandbox: string) => (p.sandbox === undefined || p.sandbox === sandbox) && (p.creator === undefined || p.creator.includes(sandbox))

/** As the executor takes one. An empty name would be a token without a limit */
const isName = (v: unknown): v is string => typeof v === 'string' && SANDBOX_NAME.test(v)

/** p9m-invite asks every 2 seconds (services/invite/main.ts) */
const INVITE_GONE_MS = 10_000
const INVITE_GONE = { error: "The service that gives a new device its certificate (p9m-invite) is not there, so this would lead nowhere. Take this release's docker-compose.yml, then docker compose up -d", status: 409 as const }
/** The command that connects a project's folder: pasted at once, not sent to anybody */
export const PROJECT_MS = 5 * 60_000

type Ops = { [K in keyof LoginOps]: (a: LoginOps[K]['in']) => LoginOps[K]['out'] | Promise<LoginOps[K]['out']> }

export function createLoginCore(o: { env?: NodeJS.ProcessEnv; now?: () => number } = {}): LoginApi & {
  proveNow(a: LoginOps['prove']['in']): LoginOps['prove']['out']
  publicPem: string
  scriptProof(): string
  invites: InvitesApi
  forGateway: ForGatewayApi
} {
  const env = o.env ?? process.env
  const now = o.now ?? (() => Date.now())
  checkSessions(env)
  checkCertificates(env)
  const { privateKey, publicPem } = newKeyPair()
  const publicKey = createPublicKey(publicPem)
  const grants = createGrants(now)
  /** For a project's folder. Apart from the others: what makes a token alone never takes one of these */
  const projects = createGrants(now, PROJECT_MS)
  const limiter = new LoginLimiter(now)
  const inTurn = turns()
  /** Replaced token → the one in its place, and the sandboxes it had */
  const replaced = new Map<string, { by: string; sandboxes: string[]; until: number }>()

  const tokensFile = () => files.tokensFile(env)
  const keysFile = () => files.keysFile(env)
  const today = () => new Date(now())
  const sign = (p: Principal) => signProof(p, privateKey, now())

  function verified(proof: string) {
    const r = verifyProof(proof, publicKey, asSigned, now())
    if ('refused' in r) throw new ProofRefused(r.refused)
    return r
  }
  /** Who a proof is for: enough to read */
  const proved = (proof: string): Principal => verified(proof).principal
  /**
   * The same, for what stays after it: not with a session's proof from before everyone was signed out (its time is in
   * whole seconds, so one from the rest of that second is refused too), nor of a token that is gone since. Tokens and
   * ADMIN_TOKEN outlive "Sign everyone out", and so do their proofs. After one browser's sign-out a proof still counts
   * for its 60 seconds: it does not say which session it came from.
   */
  function provedToWrite(proof: string): Principal {
    const { principal: p, exp } = verified(proof)
    if (p.via === 'session' && (exp - PROOF_SECONDS) * 1000 <= everyoneOutAt(env)) throw new ProofRefused('signed out')
    if (p.tokenId !== undefined && !tokenIsLive(p.tokenId, today(), tokensFile())) throw new ProofRefused('revoked token')
    return p
  }
  /** For what no limited token may do */
  function whole(p: Principal): Principal {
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
    // Not "is it empty": a limit that names nothing is still one
    if (t.sandbox !== null) return { ...base, sandbox: t.sandbox }
    return t.creator ? { ...base, creator: t.creator } : base
  }

  /** With the switch on, a session, a token or a sign-in, at the console or the Hub, counts only with a certificate of the same user */
  const lacksCertificate = (sub: string, sent: string | undefined): boolean =>
    certificateSettings(env).required && shownCertificate(sent, today(), env)?.owner !== sub

  /** A token limited to a sandbox also counts with its user's certificate for a program in that same sandbox */
  const programs = (p: Principal, sent: string | undefined): boolean => {
    const c = programCertificate(sent, today(), env)
    return c !== null && p.sandbox !== undefined && c.sandbox === p.sandbox && c.owner === p.sub
  }

  function proveNow(a: LoginOps['prove']['in']): LoginOps['prove']['out'] {
    const auth = a.authorization ?? ''
    // A wrong token never falls back to the cookie
    if (auth.startsWith('Bearer ')) {
      const principal = byToken(auth.slice(7).trim())
      const inside = principal?.sandbox !== undefined && principal.sandbox === a.from
      if (principal && (a.bare || inside || !lacksCertificate(principal.sub, a.certificate) || programs(principal, a.certificate))) return { signedIn: true, proof: sign(principal), principal }
      // Says nothing of the token: only that without its user's certificate none counts
      if (a.bare || (a.from && !principal) || !certificateSettings(env).required) return { signedIn: false }
      return { signedIn: false, needs: shownCertificate(a.certificate, today(), env) ? 'same user' : programCertificate(a.certificate, today(), env) ? 'same sandbox' : 'certificate' }
    }
    const s = activeSession(a.session, now(), env)
    if (!s || sessionIsVoid(s, env)) return { signedIn: false }
    // Taken off OIDC_ADMIN_EMAILS: a user again at once
    const role = sessionRole(s.sub, s.role, env)
    if (!subAllowed(s.sub, role, env) || lacksCertificate(s.sub, a.certificate)) return { signedIn: false }
    const principal: Principal = { sub: s.sub, role, via: 'session' }
    const value = a.renew ? renewedSession(a.session, now(), env) : null
    const active = value ? { ...s, seen: Math.floor(now() / 1000) } : s
    return { signedIn: true, proof: sign(principal), principal, session: { ...(value ? { value } : {}), exp: s.exp, idleLeft: idleLeft(active, now(), env) } }
  }

  /** Who may have a certificate: whoever may sign in here; also who may only use the Hub, and the invited apps with it */
  const mayHave = (sub: string): boolean =>
    sub === 'admin' || (sub.includes('@') && (subAllowed(sub, 'user', env) || (hubEnabled(env) && hubAllowed(sub, env))))

  /** Who and what a new certificate, or an invitation to one, is for. It lets a device in for a year: whoever has only a token must not get one out of it */
  function forDevice({ proof, name, owner, sandbox, program }: LoginOps['certificates.make']['in']): { sub: string; label: string; scope: CertificateScope } | { error: string; status: 400 } {
    const p = whole(provedToWrite(proof))
    if (p.via === 'token') throw new ProofRefused('a token')
    if (owner !== undefined && !isAdmin(p)) throw new ProofRefused('not an admin')
    const label = name.trim()
    if (!label || label.length > 40 || /[\p{C}\p{Zl}\p{Zp}]/u.test(label)) return { error: 'name must be 1-40 characters, without line breaks or control characters', status: 400 }
    // As the provider's answer is taken (oidc.ts): the owner is compared with it
    const sub = owner === undefined ? p.sub : owner.trim().toLowerCase()
    if (owner !== undefined && !mayHave(sub)) return { error: 'owner: nobody who may sign in here (admin, or an e-mail address that is allowed to)', status: 400 }
    if (sandbox !== undefined && !isName(sandbox)) throw new CallRefused('sandbox: not a sandbox name')
    if (program && sandbox === undefined) throw new CallRefused('program: in no sandbox')
    return { sub, label, scope: { sandbox: sandbox ?? null, program: program ?? false } }
  }
  /** The open invitation of a link's code, while its user may still have a certificate */
  function invited(code: string) {
    const i = lookInvitation(code, today(), env)
    return i && mayHave(i.owner) ? i : null
  }

  /**
   * One at a time: of two that open the link at once, the second finds it used. A wrong code, which anybody can send,
   * does not wait its turn. address: whose, when it came to p9m-invite
   */
  const useInvitation = async (code: string, address?: string) => invited(code) && inTurn('certificates', async () => {
    const i = invited(code)
    return i && makeCertificate(i.owner, i.name, { sandbox: i.sandbox, program: i.program }, today(), env, i.id, address)
  })
  /** An open one, of whomever */
  const inviting = () => projects.some() || listInvitations(undefined, today(), env).length > 0
  /** When p9m-invite last asked: with an older docker-compose.yml there is none */
  let inviteAsked = -Infinity
  const nobodyThere = () => certificateSettings(env).strict && now() - inviteAsked > INVITE_GONE_MS

  /** Both of the sandbox's owner and for that sandbox alone, or neither; the code is used up either way */
  const useProject = async (code: string, address: string) => projects.look(code) && inTurn('certificates', async () => {
    const g = projects.take(code)
    if (g?.for.kind !== 'sandbox' || !certificateSettings(env).strict || !mayHave(g.owner)) return null
    const { owner, for: { sandbox, docker } } = g, name = `project ${today().toISOString().slice(0, 10)}`
    const { token, info: { id, expires_at } } = createToken(owner, name, '90d', today(), sandbox, tokensFile())
    let made: MadeCertificate | { error: string; status: 409 } | undefined
    try { made = await makeCertificate(owner, name, { sandbox, program: true }, today(), env, undefined, address, { id, expires_at }) } finally {
      // Nobody gets it: it must not count
      if (!made || 'error' in made) takeToken(id, undefined, tokensFile())
    }
    return 'error' in made ? made : { sandbox, short: rawNameOf(sandbox) ?? sandbox, name, url: userUrl(env), registry: publicHost(registryHost(env), 'https', env), docker: docker ? publicTcp(tcpHost(sandbox, 'docker', env), env) : null, token, pem: made.pem }
  })
  const invites: InvitesApi = {
    call: async (op, args) => {
      const ops: { [K in keyof InvitesOps]: (a: InvitesOps[K]['in']) => InvitesOps[K]['out'] | Promise<InvitesOps[K]['out']> } = {
        open: () => { inviteAsked = now(); return certificateSettings(env).strict && inviting() },
        look: ({ code }) => { const i = invited(code); return i && toInvited(i, env) },
        use: async ({ code, address }) => { const r = await useInvitation(code, address); return r && ('error' in r ? r : given(r, env)) },
        project: ({ code, address }) => useProject(code, address),
      }
      return ops[op](args)
    },
  }

  /** Where the provider sends the browser back to: ours by the site's name, never an address the web gives */
  const callback = (site: Site) => `${site === 'hub' ? hubUrl(env) : site === 'user' ? userUrl(env) : publicUrl(env)}/auth/callback`

  const ops: Ops = {
    info: () => ({ oidc: oidcEnabled(env), provider: providerName(env), adminLogin: adminLoginEnabled(env), idleTimeout: idleTimeout(env) }),
    prove: proveNow,

    'hub.session': ({ cookie, certificate }) => {
      const s = readHubSession(cookie, now(), env)
      if (!s || hubSessionIsVoid(s, env) || !(s.sub === 'admin' || hubAllowed(s.sub, env)) || lacksCertificate(s.sub, certificate)) return null
      return { sub: s.sub, name: s.name, iat: s.iat }
    },

    // One at a time: a bcrypt check takes a while, and tries sent together would all pass the limit before one failed
    adminSignIn: ({ user, password, address, site, certificate }) => inTurn('admin', async () => {
      if (!adminLoginEnabled(env)) return { ok: false, why: 'off' }
      // Before the password: whether it is right is not said
      if (lacksCertificate('admin', certificate)) return { ok: false, why: 'certificate', of: shownCertificate(certificate, today(), env)?.owner ?? null }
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
      return beginLogin(site, callback(site), env, now())
    },
    'oidc.finish': async ({ site, query, flow, certificate }) => {
      if (!oidcEnabled(env)) return { ok: false, message: 'Sign-in failed, please try again' }
      const url = new URL(callback(site))
      url.search = query
      const refusal = (email: string) => site !== 'hub' ? purgatoriumSignInRefusal(email, env)
        : hubAllowed(email, env) ? null : 'Your account is not allowed to use the Hub.'
      try {
        const { email, name } = await finishLogin(site, url, flow, refusal, env, now())
        if (lacksCertificate(email, certificate)) return { ok: false, message: needsCertificate(email, shownCertificate(certificate, today(), env)?.owner ?? null) }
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
      if (!isAdmin(provedToWrite(proof))) return null
      const at = voidAll(now(), env)
      // Agreed to by a session that is over now: no token comes of it any more
      grants.clear()
      projects.clear()
      return { at }
    },

    'tokens.list': ({ proof }) => {
      const p = proved(proof)
      const all = listTokens(isAdmin(p) ? undefined : p.sub, tokensFile())
      return limited(p) ? all.filter(t => t.id === p.tokenId) : all
    },
    'tokens.create': ({ proof, name, expiresIn, sandbox, owner }) => {
      const p = whole(provedToWrite(proof))
      if (owner !== undefined && !isAdmin(p)) throw new ProofRefused('not an admin')
      if (sandbox !== null && !isName(sandbox)) throw new CallRefused('sandbox: not a sandbox name')
      if (owner !== undefined && (!owner || sandbox === null)) throw new CallRefused("owner: another's token is for one sandbox of theirs")
      return createToken(owner ?? p.sub, name, expiresIn, today(), sandbox, tokensFile())
    },
    'tokens.revoke': ({ proof, id }) => {
      const p = provedToWrite(proof)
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
    // In turn: a certificate being made for it is made first, and then revoked with the others
    'tokens.forget': ({ sandbox }) => inTurn('certificates', async () => {
      projects.forget(sandbox)
      forgetSandbox(sandbox, tokensFile())
      forgetSandboxCertificates(sandbox, today(), env)
      return null
    }),
    'tokens.addSandbox': ({ proof, tokenId, sandbox }) => {
      const p = provedToWrite(proof)
      if (!isName(sandbox)) return false
      const t = listTokens(p.sub, tokensFile()).find(r => r.id === tokenId)
      if (!t || t.kind !== 'creator' || (limited(p) && p.tokenId !== tokenId) || !tokenIsLive(tokenId, today(), tokensFile())) return false
      // One more, and none of its proofs would be taken any more
      if (!t.sandboxes?.includes(sandbox) && (t.sandboxes?.length ?? 0) >= CREATOR_MAX) return false
      addCreatedSandbox(tokenId, sandbox, tokensFile())
      return true
    },

    'sshKeys.list': ({ proof }) => listSshKeys(whole(proved(proof)).sub, keysFile()),
    'sshKeys.add': ({ proof, key, name }) => addSshKey(whole(provedToWrite(proof)).sub, key, name, today(), keysFile()),
    'sshKeys.remove': ({ proof, id }) => removeSshKey(id, whole(provedToWrite(proof)).sub, keysFile()),
    'sshKeys.signed': ({ owner }) => signKeys(owner, sshKeysOf(owner, keysFile()).map(k => `${k.line} ${k.name}`), privateKey, now()),

    'certificates.list': ({ proof }) => {
      const p = whole(proved(proof))
      return listCertificates(isAdmin(p) ? undefined : p.sub, env)
    },
    // One at a time: making keys takes a while, and the list must not change meanwhile
    'certificates.make': a => inTurn('certificates', async () => {
      const f = forDevice(a)
      return 'error' in f ? f : makeCertificate(f.sub, f.label, f.scope, today(), env)
    }),
    'certificates.revoke': ({ proof, id }) => {
      const p = whole(provedToWrite(proof))
      if (p.via === 'token') throw new ProofRefused('a token')
      return revokeCertificate(id, isAdmin(p) ? undefined : p.sub, today(), env)
    },

    'invitations.make': a => inTurn('certificates', async () => {
      const f = forDevice(a)
      if ('error' in f) return f
      // The link carries a key to the device
      if (!publicUrl(env).startsWith('https://')) return { error: 'An invitation needs HTTPS: PUBLIC_URL has to start with https://', status: 409 }
      // Its link would lead nowhere
      if (nobodyThere()) return INVITE_GONE
      return makeInvitation(f.sub, f.label, f.scope, today(), env)
    }),
    'invitations.list': ({ proof }) => {
      const p = whole(proved(proof))
      return listInvitations(isAdmin(p) ? undefined : p.sub, today(), env)
    },
    'invitations.cancel': ({ proof, id }) => {
      const p = whole(provedToWrite(proof))
      if (p.via === 'token') throw new ProofRefused('a token')
      return cancelInvitation(id, isAdmin(p) ? undefined : p.sub, today(), env)
    },
    'projects.make': ({ proof, sandbox, docker, owner }) => {
      const f = forDevice({ proof, name: 'project', owner, sandbox, program: true })
      if ('error' in f) return f
      if (!certificateSettings(env).strict) return { error: 'Only while this server lets nobody in without a client certificate', status: 409 }
      if (nobodyThere()) return INVITE_GONE
      // Said here: the command itself could only fail
      const full = tooManyOf(f.sub, today(), env)
      if (full) return full
      const code = projects.make({ owner: f.sub, admin: false, for: { kind: 'sandbox', sandbox, docker } })
      return code === null ? { error: 'Too many commands wait to be used: use one of them, or try again in 5 minutes', status: 409 } : { code }
    },
    'invitations.look': ({ code }) => {
      const i = invited(code)
      return i && { owner: i.owner, name: i.name, sandbox: i.sandbox, program: i.program, expires_at: i.expires_at }
    },
    'invitations.use': ({ code }) => useInvitation(code),
    'invitations.uses': () => invitationUses(env),
    // In turn with those that make one: they read the list, make the keys, and write it
    'invitations.reported': ({ ids }) => inTurn('certificates', async () => { forgetUses(ids, env); return null }),

    'certificates.check': ({ certificate }) => {
      const c = countingCertificate(certificate, today(), env)
      const whole = c?.sandbox === null ? c : null
      return { ...certificateSettings(env), owner: whole?.owner ?? null, sandbox: c?.sandbox ?? null, program: c?.program ?? false, name: whole?.name ?? null, expires_at: whole?.expires_at ?? null, inviting: inviting(), uses: invitationUses(env).length }
    },
    // One at a time with the others: making keys takes a while
    'certificates.own': () => inTurn('certificates', () => ownCertificate(today(), env)),
    'certificates.wasStrict': () => { wasStrict(env); return null },
    'certificates.require': ({ proof, on, strict, certificate }) => {
      const p = whole(provedToWrite(proof))
      if (!isAdmin(p)) throw new ProofRefused('not an admin')
      if (on && (p.via !== 'session' || shownCertificate(certificate, today(), env)?.owner !== p.sub)) return { ok: false, why: 'certificate' }
      // Every link of ours, and the provider's way back, would lead to an address where no browser can show one
      if (on && !publicUrl(env).startsWith('https://')) return { ok: false, why: 'http' }
      requireCertificates(!on ? 'off' : strict ? 'strict' : 'required', env)
      return { ok: true }
    },

    'grant.make': ({ proof, for: what, owner }) => {
      const p = provedToWrite(proof)
      // Someone agrees in their browser. A token never does: what it made would outlive it, and an admin's own token,
      // which is a user's, would come back as an admin's proof
      // The keys are different: a token that reaches the sandbox reads them anyway, and no more comes back
      if ((p.via !== 'session' && what.kind !== 'keys') || (owner !== undefined && (!isAdmin(p) || !owner))) return null
      // Nor does what grant.keys gave leave another: they would never end, whatever is revoked or signed out
      if (p.via === 'token' && p.tokenId === undefined) return null
      if (!(what.kind === 'sandbox' ? isName(what.sandbox)
        : what.kind === 'keys' ? isName(what.sandbox) && reaches(p, what.sandbox)
        : what.kind === 'creator' && (what.sandbox === null || isName(what.sandbox)))) return null
      const code = grants.make({ owner: owner ?? p.sub, admin: isAdmin(p), tokenId: p.tokenId, for: what })
      return code === null ? null : { code }
    },
    'grant.use': ({ code, replaces, tokenName }) => {
      // One more sandbox for a token that is gone meanwhile: refused before the grant is used up
      const asked = grants.look(code)
      if (asked?.for.kind === 'keys') return { ok: false }
      if (asked?.for.kind === 'creator' && asked.for.sandbox !== null && replaces !== undefined && !isLiveCreator(replaces, asked.owner, today(), tokensFile())) return { ok: false }
      const g = grants.take(code)
      // Taken off the lists since they agreed: their token would not work, and this answer's proof must not either
      if (!g || g.for.kind === 'keys' || !subAllowed(g.owner, 'user', env)) return { ok: false }
      const made = g.for.kind === 'creator'
        ? replaceCreatorToken({ owner: g.owner, sandbox: g.for.sandbox, replaces, name: tokenName, max: CREATOR_MAX }, today(), tokensFile())
        : { ...createToken(g.owner, tokenName ?? `Claude Code init ${today().toISOString().slice(0, 10)}`, '90d', today(), g.for.sandbox, tokensFile()), replaced: null }
      // Too many sandboxes for a proof: the old token goes on as it was
      if (!made) return { ok: false }
      for (const [id, r] of replaced) if (r.until <= now()) replaced.delete(id)
      if (made.replaced) replaced.set(made.replaced.id, { by: made.info.id, sandboxes: made.replaced.sandboxes, until: now() + REPLACED_MS })
      const principal: Principal = {
        // An admin's only when an admin agreed: an owner's name alone gives nobody more than they had
        sub: g.owner, role: g.admin && isAdminOwner(g.owner, env) ? 'admin' : 'user', via: 'token', tokenId: made.info.id,
        ...(g.for.kind === 'creator' ? { creator: made.info.sandboxes ?? [] } : { sandbox: g.for.sandbox }),
      }
      return { ok: true, ...made, proof: sign(principal), principal }
    },
    'grant.keys': ({ code }) => {
      if (grants.look(code)?.for.kind !== 'keys') return { ok: false }
      const g = grants.take(code)
      if (g?.for.kind !== 'keys') return { ok: false }
      if (g.tokenId !== undefined && !tokenIsLive(g.tokenId, today(), tokensFile())) return { ok: false }
      // An admin gets at the sandbox of someone who is off the lists too
      if (!g.admin && !subAllowed(g.owner, 'user', env)) return { ok: false }
      const principal: Principal = { sub: g.owner, role: 'user', via: 'token', sandbox: g.for.sandbox }
      return { ok: true, proof: sign(principal), principal }
    },
  }

  /** One that counts, of someone who may still sign in here: it opens a way into a sandbox by itself, and works for a year */
  function ofSomeoneHere(certificate: string) {
    const c = countingCertificate(certificate, today(), env)
    if (!c) return null
    const role = isAdminOwner(c.owner, env) ? 'admin' as const : 'user' as const
    return subAllowed(c.owner, role, env) ? { ...c, role } : null
  }
  const gatewayOps: { [K in keyof ForGateway]: (a: ForGateway[K]['in']) => ForGateway[K]['out'] } = {
    counts: ({ certificate }) => ofSomeoneHere(certificate) !== null,
    // One for a sandbox's apps is for their visitors: it opens no Docker
    pass: ({ certificate, to }) => {
      const c = ofSomeoneHere(certificate)
      if (!c || (c.sandbox !== null && !c.program)) return null
      return signPass({ to, sub: c.owner, role: c.role, ...(c.sandbox !== null ? { program: c.sandbox } : {}) }, privateKey, now())
    },
  }

  return {
    // async: a refused proof is a rejection, also where the work itself is synchronous
    async call(op, args) { return ops[op](args) },
    proveNow,
    publicPem,
    invites,
    forGateway: { call: async (op, args) => gatewayOps[op](args as never) as never },
    scriptProof: () => sign({ sub: 'admin', role: 'admin', via: 'admin-token' }),
  }
}
