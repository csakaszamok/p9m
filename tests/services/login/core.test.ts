import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPublicKey } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let claims: Record<string, unknown> = {}
const redirects: string[] = []
vi.mock('openid-client', () => ({
  discovery: vi.fn(async () => ({ issuer: 'mock' })),
  allowInsecureRequests: Symbol('insecure'),
  randomPKCECodeVerifier: () => 'verifier',
  calculatePKCECodeChallenge: async () => 'challenge',
  randomState: () => 'state-1',
  randomNonce: () => 'nonce-1',
  buildAuthorizationUrl: (_c: unknown, p: Record<string, string>) => new URL(`https://accounts.x.test/auth?${new URLSearchParams(p)}`),
  authorizationCodeGrant: vi.fn(async (_c: unknown, url: URL, checks: { expectedState: string }) => {
    redirects.push(url.href)
    if (url.searchParams.get('state') !== checks.expectedState) throw new Error('state mismatch')
    return { claims: () => claims }
  }),
}))

import { createLoginCore } from '../../../services/login/core'
import { CallRefused, ProofRefused } from '../../../services/login/ops'
import { CREATOR_MAX, newKeyPair, signProof, verifyKeys, verifyProof } from '../../../services/login/seal'
import { principalCheck } from '../../../services/executor/wire'
import { createHubSession, createSession, signValue } from '../../../services/session'
import { SESSION_MAX_AGE } from '../../../services/cookies'
import { voidAll } from '../../../services/login/sessions'
import type { Principal } from '../../../services/principal'

const T = 1_800_000_000_000
const S = T / 1000
const MIN = 60_000
const ANN = 'ann@x.test', BOB = 'bob@x.test'
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f ann@laptop'

let now: number
let env: NodeJS.ProcessEnv
let core: ReturnType<typeof createLoginCore>

// Not in process.env: what the core reads must come from the environment it was given
beforeEach(() => {
  now = T
  claims = { email: 'Ann@X.test', email_verified: true, name: 'Ann' }
  redirects.length = 0
  vi.stubEnv('SESSION_SECRET', 'not-the-core-s')
  vi.stubEnv('ADMIN_TOKEN', 'not-the-core-s')
  env = {
    LOGIN_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'login-core-')),
    ADMIN_TOKEN: 'admin-secret', ADMIN_USER: 'root', ADMIN_PASSWORD: 'right', ADMIN_LOGIN: 'on', SESSION_SECRET: 'core-test-secret',
    HOST_DOMAIN: 'x.test', PUBLIC_URL: 'https://p9m.x.test/', USER_HOST: 'sbx.x.test', HUB_HOST: 'hub.x.test', HUB_ENABLED: 'true',
    OIDC_ISSUER: 'https://accounts.x.test', OIDC_CLIENT_ID: 'cid', OIDC_CLIENT_SECRET: 'csecret',
    OIDC_ALLOWED_DOMAINS: 'x.test', OIDC_ADMIN_EMAILS: 'boss@x.test', HUB_ALLOWED_DOMAINS: 'viewers.test',
  }
  core = createLoginCore({ env, now: () => now })
})

const bearer = (token: string) => core.proveNow({ authorization: `Bearer ${token}` })
const who = (r: ReturnType<typeof bearer>) => r.signedIn ? r.principal : null
const session = (sub: string, role: 'user' | 'admin' = 'user', at = now) => createSession(sub, role, at, env)
const proofOf = (a: Parameters<typeof core.proveNow>[0]) => { const r = core.proveNow(a); if (!r.signedIn) throw new Error('not signed in'); return r.proof }
const ann = () => proofOf({ session: session(ANN) })
const bob = () => proofOf({ session: session(BOB) })
const admin = () => proofOf({ authorization: 'Bearer admin-secret' })
const adminHere = () => proofOf({ session: session('admin', 'admin') })
const boss = () => proofOf({ session: session('boss@x.test', 'admin') })
const newToken = async (proof: string, sandbox: string | null = null) => (await core.call('tokens.create', { proof, name: 'laptop', expiresIn: '90d', sandbox })).token
const grantOf = async (proof: string, what: { kind: 'sandbox'; sandbox: string } | { kind: 'creator'; sandbox: string | null }, owner?: string) =>
  (await core.call('grant.make', { proof, for: what, ...(owner !== undefined ? { owner } : {}) }))!.code
const creator = async (proof: string, sandbox: string | null) => {
  const r = await core.call('grant.use', { code: await grantOf(proof, { kind: 'creator', sandbox }) })
  if (!r.ok) throw new Error('refused')
  return r
}

describe('prove', () => {
  it('ADMIN_TOKEN, a personal token, a scoped one, a creator one: the principals of today', async () => {
    expect(who(bearer('admin-secret'))).toEqual({ sub: 'admin', role: 'admin', via: 'admin-token' })
    const personal = await core.call('tokens.create', { proof: ann(), name: 'a', expiresIn: '30d', sandbox: null })
    expect(who(bearer(personal.token))).toEqual({ sub: ANN, role: 'user', via: 'token', tokenId: personal.info.id })
    const scoped = await core.call('tokens.create', { proof: ann(), name: 'b', expiresIn: 'never', sandbox: 'p9m-a' })
    expect(who(bearer(scoped.token))).toEqual({ sub: ANN, role: 'user', via: 'token', tokenId: scoped.info.id, sandbox: 'p9m-a' })
    const made = await creator(ann(), 'p9m-a')
    expect(who(bearer(made.token))).toEqual({ sub: ANN, role: 'user', via: 'token', tokenId: made.info.id, creator: ['p9m-a'] })
  })

  it('a session: its user, or the admin; one taken off OIDC_ADMIN_EMAILS is a user again', () => {
    expect(who(core.proveNow({ session: session(ANN) }))).toEqual({ sub: ANN, role: 'user', via: 'session' })
    expect(who(core.proveNow({ session: session('admin', 'admin') }))).toEqual({ sub: 'admin', role: 'admin', via: 'session' })
    const boss = session('boss@x.test', 'admin')
    expect(who(core.proveNow({ session: boss }))).toEqual({ sub: 'boss@x.test', role: 'admin', via: 'session' })
    env.OIDC_ADMIN_EMAILS = ''
    expect(who(core.proveNow({ session: boss }))).toEqual({ sub: 'boss@x.test', role: 'user', via: 'session' })
  })

  it('the proof says the same, for 60 seconds, under the key it gives out', () => {
    const r = core.proveNow({ session: session(ANN) })
    if (!r.signedIn) throw new Error()
    const pub = createPublicKey(core.publicPem)
    expect(verifyProof(r.proof, pub, principalCheck, now)).toEqual({ principal: r.principal, exp: S + 60 })
    expect(verifyProof(r.proof, pub, principalCheck, now + MIN)).toEqual({ refused: 'expired' })
    expect(createLoginCore({ env }).publicPem).not.toBe(core.publicPem)
  })

  it('nothing, a wrong token, a forged cookie: not signed in; a wrong token never falls back to the cookie', () => {
    for (const a of [{}, { authorization: '' }, { authorization: 'Bearer ' }, { authorization: 'Bearer admin-secre' }, { authorization: 'Bearer p9m_x' }, { session: 'a.b' }, { session: createSession(ANN, 'user', now, { SESSION_SECRET: 'x' }) }]) {
      expect(core.proveNow(a)).toEqual({ signedIn: false })
    }
    expect(core.proveNow({ authorization: 'Bearer bad', session: session(ANN) })).toEqual({ signedIn: false })
    env.ADMIN_TOKEN = ''
    expect(core.proveNow({ authorization: 'Bearer ' })).toEqual({ signedIn: false })
  })

  it('a Hub cookie is no session, and a session no Hub cookie', async () => {
    expect(core.proveNow({ session: createHubSession('admin', null, now, env) })).toEqual({ signedIn: false })
    expect(await core.call('hub.session', { cookie: session('admin', 'admin') })).toBeNull()
  })

  it('a revoked token and a user taken off OIDC_ALLOWED_EMAILS are not signed in', async () => {
    const { token, info } = await core.call('tokens.create', { proof: ann(), name: 'a', expiresIn: '90d', sandbox: null })
    const kept = await newToken(ann())
    expect(await core.call('tokens.revoke', { proof: ann(), id: info.id })).toEqual({ sandboxes: [] })
    expect(bearer(token).signedIn).toBe(false)
    expect(bearer(kept).signedIn).toBe(true)
    env.OIDC_ALLOWED_DOMAINS = ''
    env.OIDC_ALLOWED_EMAILS = BOB
    expect(bearer(kept).signedIn).toBe(false)
    expect(core.proveNow({ session: session(ANN) }).signedIn).toBe(false)
    expect(core.proveNow({ session: session(BOB) }).signedIn).toBe(true)
  })

  it('renew only when asked: without it no cookie comes back and the idle time runs out', () => {
    const v = session(ANN)
    now = T + 20 * MIN
    expect(core.proveNow({ session: v })).toMatchObject({ signedIn: true, session: { exp: S + SESSION_MAX_AGE, idleLeft: 600 } })
    expect(core.proveNow({ session: v })).not.toHaveProperty('session.value')
    const r = core.proveNow({ session: v, renew: true })
    if (!r.signedIn) throw new Error()
    expect(r.session).toEqual({ value: expect.any(String), exp: S + SESSION_MAX_AGE, idleLeft: 1800 })
    now = T + 30 * MIN
    expect(core.proveNow({ session: v, renew: true }).signedIn).toBe(false)
    expect(core.proveNow({ session: r.session!.value }).signedIn).toBe(true)
    env.SESSION_IDLE_TIMEOUT = 'off'
    expect(core.proveNow({ session: v })).toMatchObject({ signedIn: true, session: { idleLeft: null } })
  })

  it('a token has no session to renew', async () => {
    expect(core.proveNow({ authorization: `Bearer ${await newToken(ann())}`, renew: true })).not.toHaveProperty('session')
  })
})

describe('signing out', () => {
  it('a cookie from before the upgrade (no id, no iat) signs in, and can be signed out alone', async () => {
    const old = signValue({ sub: ANN, role: 'user', exp: S + 86400, seen: S }, env)
    const other = session(ANN)
    expect(core.proveNow({ session: old }).signedIn).toBe(true)
    expect(await core.call('signOut', { session: old })).toEqual({ sub: ANN })
    expect(core.proveNow({ session: old }).signedIn).toBe(false)
    expect(core.proveNow({ session: other }).signedIn).toBe(true)
  })

  it.each(['new', 'old'])('the renewed text of a signed-out session is void too (%s)', async kind => {
    const v = kind === 'new' ? session(ANN) : signValue({ sub: ANN, role: 'user', exp: S + 86400, seen: S }, env)
    now += MIN
    const r = core.proveNow({ session: v, renew: true })
    const renewed = r.signedIn ? r.session!.value! : ''
    expect(core.proveNow({ session: renewed }).signedIn).toBe(true)
    await core.call('signOut', { session: v })
    expect(core.proveNow({ session: renewed }).signedIn).toBe(false)
    expect(core.proveNow({ session: renewed, renew: true })).toEqual({ signedIn: false })
  })

  it("ends the user's Hub cookies; the Hub's own sign-out leaves the session", async () => {
    const hub = createHubSession(ANN, 'Ann', now, env), s = session(ANN)
    expect(await core.call('hub.session', { cookie: hub })).toEqual({ sub: ANN, name: 'Ann', iat: T })
    expect(await core.call('signOut', { hub })).toEqual({ sub: ANN })
    expect(await core.call('hub.session', { cookie: hub })).toBeNull()
    expect(core.proveNow({ session: s }).signedIn).toBe(true)
    now += 1
    const again = createHubSession(ANN, 'Ann', now, env)
    await core.call('signOut', { session: s })
    expect(await core.call('hub.session', { cookie: again })).toBeNull()
  })

  it('nobody signed in: nobody signed out', async () => {
    expect(await core.call('signOut', {})).toEqual({ sub: null })
    expect(await core.call('signOut', { session: 'a.b', hub: 'c.d' })).toEqual({ sub: null })
  })

  it("sign everyone out ends the admin's own session and leaves tokens; a new core from the same files agrees", async () => {
    const mine = session('admin', 'admin'), hers = session(ANN), hub = createHubSession(ANN, null, now, env)
    const token = await newToken(ann())
    const code = await grantOf(ann(), { kind: 'creator', sandbox: null })
    now += 1000
    expect(await core.call('signOutAll', { proof: proofOf({ session: mine }) })).toEqual({ at: T + 1000 })
    // An agreement given by a session that is over now makes no token any more
    expect(await core.call('grant.use', { code })).toEqual({ ok: false })
    now += 1
    const after = session('admin', 'admin')
    for (const c of [core, createLoginCore({ env, now: () => now })]) {
      expect(c.proveNow({ session: mine }).signedIn).toBe(false)
      expect(c.proveNow({ session: hers }).signedIn).toBe(false)
      expect(await c.call('hub.session', { cookie: hub })).toBeNull()
      expect(c.proveNow({ authorization: `Bearer ${token}` }).signedIn).toBe(true)
      expect(c.proveNow({ session: after }).signedIn).toBe(true)
    }
  })

  it("only the admin's proof signs everyone out; an expired one does not", async () => {
    const hers = session(ANN), late = admin()
    expect(await core.call('signOutAll', { proof: ann() })).toBeNull()
    now += MIN
    await expect(core.call('signOutAll', { proof: late })).rejects.toThrow(ProofRefused)
    await expect(core.call('signOutAll', { proof: '' })).rejects.toThrow(ProofRefused)
    const forged = signProof({ sub: 'admin', role: 'admin', via: 'session' }, newKeyPair().privateKey, now)
    await expect(core.call('signOutAll', { proof: forged })).rejects.toThrow(ProofRefused)
    expect(core.proveNow({ session: hers }).signedIn).toBe(true)
  })

  it('with the clock set back: the answer is the date that counts', async () => {
    await core.call('signOutAll', { proof: adminHere() })
    now = T - 5000
    voidAll(T + 5000, env)
    now = T + 6000
    expect(await core.call('signOutAll', { proof: adminHere() })).toEqual({ at: T + 6000 })
    voidAll(T + 9000, env)
    // A proof the later date does not cover: signed by a clock already past it
    now = T + 10_000
    const proof = adminHere()
    now = T + 8000
    expect(await core.call('signOutAll', { proof })).toEqual({ at: T + 9000 })
  })

  it('an unreadable sessions.json stops the start', () => {
    fs.writeFileSync(path.join(env.LOGIN_DATA_DIR!, 'sessions.json'), '{"before":')
    expect(() => createLoginCore({ env })).toThrow(/sessions\.json/)
  })
})

describe('the Hub cookie', () => {
  it('for a builder, a viewer and the admin; not for someone off the lists', async () => {
    const at = (sub: string) => core.call('hub.session', { cookie: createHubSession(sub, null, now, env) })
    expect((await at(ANN))?.sub).toBe(ANN)
    expect((await at('vic@viewers.test'))?.sub).toBe('vic@viewers.test')
    expect((await at('admin'))?.sub).toBe('admin')
    expect(await at('eve@evil.test')).toBeNull()
  })
})

describe('adminSignIn', () => {
  const tryIt = (password: string, address = '1.2.3.4', user = 'root', site: 'admin' | 'hub' = 'admin') => core.call('adminSignIn', { user, password, address, site })

  it("gives the session, or the Hub's, for the right password", async () => {
    const r = await tryIt('right')
    expect(r.ok && who(core.proveNow({ session: r.cookie }))).toEqual({ sub: 'admin', role: 'admin', via: 'session' })
    const h = await tryIt('right', '1.2.3.4', 'root', 'hub')
    expect(h.ok && await core.call('hub.session', { cookie: h.cookie })).toEqual({ sub: 'admin', name: null, iat: T })
    expect(h.ok && core.proveNow({ session: h.cookie }).signedIn).toBe(false)
  })

  it('says why not: a bad password, an unknown user, off', async () => {
    expect(await tryIt('wrong')).toEqual({ ok: false, why: 'bad password' })
    expect(await tryIt('right', '1.2.3.4', 'ruth')).toEqual({ ok: false, why: 'unknown user' })
    env.ADMIN_LOGIN = ''
    expect(await tryIt('right')).toEqual({ ok: false, why: 'off' })
  })

  it('one address waits after 5 failures, also with the right password', async () => {
    for (let i = 0; i < 5; i++) await tryIt('wrong')
    expect(await tryIt('right')).toEqual({ ok: false, why: 'throttled', waitMs: MIN })
    expect((await tryIt('right', '5.6.7.8')).ok).toBe(true)
    now += MIN
    expect((await tryIt('right')).ok).toBe(true)
  })

  it('30 wrong passwords from 30 addresses: the 31st address waits; a token still works', async () => {
    const token = await newToken(ann())
    for (let i = 0; i < 30; i++) expect(await tryIt('wrong', `10.0.0.${i}`)).toMatchObject({ why: 'bad password' })
    expect(await tryIt('right', '10.0.1.1')).toEqual({ ok: false, why: 'throttled', waitMs: 60 * MIN })
    expect(bearer(token).signedIn).toBe(true)
    expect(bearer('admin-secret').signedIn).toBe(true)
  })

  it('many tries at once do not slip past the limit together', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => tryIt('wrong')))
    expect(all.filter(r => !r.ok && r.why === 'bad password')).toHaveLength(5)
    expect(all.filter(r => !r.ok && r.why === 'throttled')).toHaveLength(7)
  })
})

describe('oidc', () => {
  const finish = async (site: 'admin' | 'user' | 'hub') => {
    const { flow } = await core.call('oidc.begin', { site })
    return core.call('oidc.finish', { site, query: '?code=c&state=state-1', flow })
  }

  it.each([['admin', 'https://p9m.x.test/auth/callback'], ['user', 'https://sbx.x.test/auth/callback'], ['hub', 'https://hub.x.test/auth/callback']] as const)('the %s site comes back to %s, on both ways', async (site, address) => {
    const { url } = await core.call('oidc.begin', { site })
    expect(new URL(url).searchParams.get('redirect_uri')).toBe(address)
    expect((await finish(site)).ok).toBe(true)
    expect(redirects).toEqual([`${address}?code=c&state=state-1`])
  })

  it('a query cannot change the address', async () => {
    const { flow } = await core.call('oidc.begin', { site: 'user' })
    await core.call('oidc.finish', { site: 'user', query: '@evil.test/x?state=state-1', flow })
    expect(new URL(redirects[0]).origin + new URL(redirects[0]).pathname).toBe('https://sbx.x.test/auth/callback')
  })

  it('gives a session for its own user and role, for the Hub a Hub cookie', async () => {
    const r = await finish('user')
    expect(r).toMatchObject({ ok: true, email: ANN, name: 'Ann', role: 'user' })
    expect(r.ok && who(core.proveNow({ session: r.cookie }))).toEqual({ sub: ANN, role: 'user', via: 'session' })
    const h = await finish('hub')
    expect(h.ok && await core.call('hub.session', { cookie: h.cookie })).toEqual({ sub: ANN, name: 'Ann', iat: T })
    claims = { email: 'boss@x.test' }
    const b = await finish('admin')
    expect(b).toMatchObject({ ok: true, role: 'admin' })
    expect(b.ok && who(core.proveNow({ session: b.cookie }))).toMatchObject({ role: 'admin' })
  })

  it('refuses with a text: not allowed here, a viewer outside the Hub, a wrong state, an old or missing flow', async () => {
    claims = { email: 'eve@evil.test' }
    expect(await finish('user')).toMatchObject({ ok: false, message: expect.stringContaining('may not sign in here') })
    expect(await finish('hub')).toEqual({ ok: false, message: 'Your account is not allowed to use the Hub.' })
    claims = { email: 'vic@viewers.test' }
    expect(await finish('user')).toMatchObject({ ok: false, message: expect.stringContaining('the Hub only') })
    expect((await finish('hub')).ok).toBe(true)
    const { flow } = await core.call('oidc.begin', { site: 'user' })
    expect(await core.call('oidc.finish', { site: 'user', query: '?code=c&state=other', flow })).toEqual({ ok: false, message: 'Sign-in failed, please try again' })
    expect(await core.call('oidc.finish', { site: 'user', query: '?code=c&state=state-1' })).toEqual({ ok: false, message: 'Sign-in expired, please try again' })
    now += 11 * MIN
    expect(await core.call('oidc.finish', { site: 'user', query: '?code=c&state=state-1', flow })).toEqual({ ok: false, message: 'Sign-in expired, please try again' })
  })

  it('a sign-in begun on one site is not finished on another; one begun before the upgrade starts again', async () => {
    const again = { ok: false, message: 'Sign-in expired, please try again' }
    for (const [from, to] of [['hub', 'user'], ['hub', 'admin'], ['user', 'hub'], ['user', 'admin'], ['admin', 'user']] as const) {
      const { flow } = await core.call('oidc.begin', { site: from })
      expect(await core.call('oidc.finish', { site: to, query: '?code=c&state=state-1', flow }), `${from} to ${to}`).toEqual(again)
    }
    const old = signValue({ verifier: 'v', state: 'state-1', nonce: 'n', exp: Math.floor(now / 1000) + 600 }, env)
    expect(await core.call('oidc.finish', { site: 'user', query: '?code=c&state=state-1', flow: old })).toEqual(again)
    expect(redirects).toEqual([])
  })

  it('info: what the sign-in page shows', async () => {
    env.OIDC_PROVIDER_NAME = 'Company'
    expect(await core.call('info', {})).toEqual({ oidc: true, provider: 'Company', adminLogin: true, idleTimeout: 1800 })
    env.OIDC_CLIENT_SECRET = ''
    env.ADMIN_LOGIN = 'off'
    env.SESSION_IDLE_TIMEOUT = 'off'
    expect(await core.call('info', {})).toEqual({ oidc: false, provider: 'Company', adminLogin: false, idleTimeout: null })
    await expect(core.call('oidc.begin', { site: 'user' })).rejects.toThrow('OIDC')
  })
})

describe('grants', () => {
  it('a grant works once, not after 15 minutes, and owner needs the admin', async () => {
    const code = await grantOf(ann(), { kind: 'sandbox', sandbox: 'p9m-a' })
    const both = await Promise.all([core.call('grant.use', { code }), core.call('grant.use', { code })])
    expect(both.map(r => r.ok)).toEqual([true, false])
    expect(await core.call('tokens.list', { proof: ann() })).toHaveLength(1)
    const late = await grantOf(ann(), { kind: 'sandbox', sandbox: 'p9m-a' })
    now += 15 * MIN
    expect(await core.call('grant.use', { code: late })).toEqual({ ok: false })
    const a = { kind: 'sandbox', sandbox: 'p9m-a' } as const
    expect(await core.call('grant.make', { proof: bob(), for: a, owner: ANN })).toBeNull()
    expect(await core.call('grant.make', { proof: adminHere(), for: a, owner: '' })).toBeNull()
    const r = await core.call('grant.use', { code: await grantOf(adminHere(), a, ANN) })
    expect(r).toMatchObject({ ok: true, principal: { sub: ANN, role: 'user' }, info: { owner: ANN } })
  })

  it('a creator grant with the old token inherits its sandboxes and revokes it, in one step', async () => {
    const { token: oldToken, info: oldInfo } = await creator(ann(), 'p9m-a')
    const code = await grantOf(ann(), { kind: 'creator', sandbox: 'p9m-b' })
    const r = await core.call('grant.use', { code, replaces: oldToken })
    expect(r).toMatchObject({ ok: true, replaced: { id: oldInfo.id, sandboxes: ['p9m-a'] }, principal: { creator: ['p9m-a', 'p9m-b'] } })
    expect(core.proveNow({ authorization: `Bearer ${oldToken}` }).signedIn).toBe(false)
    expect(r.ok && who(bearer(r.token))).toEqual(r.ok && r.principal)
    expect((await core.call('tokens.list', { proof: ann() })).map(t => t.id)).toEqual([r.ok && r.info.id])
  })

  it('the replaced token stays in tokens.reach for 60 s, while the new one reaches the sandbox', async () => {
    const one = await creator(ann(), 'p9m-a')
    const use = async (replaces: string) => { const r = await core.call('grant.use', { code: await grantOf(ann(), { kind: 'creator', sandbox: 'p9m-b' }), replaces }); if (!r.ok) throw new Error(); return r }
    const two = await use(one.token)
    const reach = async (sandbox: string) => (await core.call('tokens.reach', { sandbox })).sort()
    expect(await reach('p9m-a')).toEqual([one.info.id, two.info.id].sort())
    expect(await reach('p9m-b')).toEqual([two.info.id])
    // Renewed again at once: both before it
    const three = await use(two.token)
    expect(await reach('p9m-a')).toEqual([one.info.id, two.info.id, three.info.id].sort())
    now += MIN
    expect(await reach('p9m-a')).toEqual([three.info.id])
    // Revoked, or the sandbox gone: the old one does not outlive it
    const four = await use(three.token)
    await core.call('tokens.forget', { sandbox: 'p9m-a' })
    expect(await reach('p9m-a')).toEqual([])
    expect(await reach('p9m-b')).toEqual([three.info.id, four.info.id].sort())
    await core.call('tokens.revoke', { proof: ann(), id: four.info.id })
    expect(await reach('p9m-b')).toEqual([])
  })

  it("another owner's old token is ignored: not inherited, not revoked", async () => {
    const { token: bobs } = await creator(bob(), 'p9m-b')
    const personal = await newToken(ann())
    for (const replaces of [bobs, personal, 'p9m_nope', '']) {
      const r = await core.call('grant.use', { code: await grantOf(ann(), { kind: 'creator', sandbox: null }), replaces })
      expect(r).toMatchObject({ ok: true, replaced: null, principal: { creator: [] } })
    }
    expect(bearer(bobs).signedIn).toBe(true)
    expect(bearer(personal).signedIn).toBe(true)
  })

  it('an old token that is over is not inherited', async () => {
    const { token } = await creator(ann(), 'p9m-a')
    now += 91 * 86_400_000
    const r = await core.call('grant.use', { code: await grantOf(ann(), { kind: 'creator', sandbox: null }), replaces: token })
    expect(r).toMatchObject({ ok: true, replaced: null, principal: { creator: [] } })
  })

  it('one that opens a sandbox and names an old token that does not work any more: refused, and the grant still works', async () => {
    const gone = await creator(ann(), 'p9m-a')
    await core.call('tokens.revoke', { proof: ann(), id: gone.info.id })
    const { token: bobs } = await creator(bob(), 'p9m-b')
    const live = await creator(ann(), 'p9m-c')
    const code = await grantOf(ann(), { kind: 'creator', sandbox: 'p9m-new' })
    const before = (await core.call('tokens.list', { proof: admin() })).map(t => t.id)
    for (const replaces of [gone.token, bobs, await newToken(bob()), '']) expect(await core.call('grant.use', { code, replaces })).toEqual({ ok: false })
    expect((await core.call('tokens.list', { proof: admin() })).filter(t => t.kind === 'creator').map(t => t.id)).toEqual(before)
    expect(await core.call('grant.use', { code, replaces: live.token })).toMatchObject({ ok: true, principal: { creator: ['p9m-c', 'p9m-new'] } })
  })

  it("a scoped grant's proof reaches that sandbox only", async () => {
    const old = await creator(ann(), 'p9m-z')
    const r = await core.call('grant.use', { code: await grantOf(ann(), { kind: 'sandbox', sandbox: 'p9m-a' }), tokenName: 'Claude Code init', replaces: old.token })
    if (!r.ok) throw new Error()
    const p: Principal = { sub: ANN, role: 'user', via: 'token', tokenId: r.info.id, sandbox: 'p9m-a' }
    expect(r.principal).toEqual(p)
    expect(verifyProof(r.proof, createPublicKey(core.publicPem), principalCheck, now)).toEqual({ principal: p, exp: S + 60 })
    expect(r.info).toMatchObject({ name: 'Claude Code init', sandbox: 'p9m-a', kind: null, expires_at: new Date(T + 90 * 86_400_000).toISOString() })
    expect(r.replaced).toBeNull()
    expect(bearer(old.token).signedIn).toBe(true)
  })

  it("an admin owner's proof has the admin's role, and still only its sandboxes", async () => {
    const r = await creator(boss(), 'p9m-a')
    expect(r.principal).toEqual({ sub: 'boss@x.test', role: 'admin', via: 'token', tokenId: r.info.id, creator: ['p9m-a'] })
    expect(await core.call('signOutAll', { proof: r.proof })).toBeNull()
    expect(await core.call('grant.make', { proof: r.proof, for: { kind: 'creator', sandbox: null }, owner: ANN })).toBeNull()
    await newToken(ann())
    expect((await core.call('tokens.list', { proof: r.proof })).map(t => t.id)).toEqual([r.info.id])
  })

  it('only a browser session agrees to one: no token, not the admin\'s own nor ADMIN_TOKEN', async () => {
    const bossToken = proofOf({ authorization: `Bearer ${await newToken(boss())}` })
    const annToken = proofOf({ authorization: `Bearer ${await newToken(ann())}` })
    for (const proof of [bossToken, annToken, admin(), core.scriptProof()]) {
      for (const what of [{ kind: 'creator', sandbox: 'p9m-ann' }, { kind: 'creator', sandbox: null }, { kind: 'sandbox', sandbox: 'p9m-ann' }] as const) {
        expect(await core.call('grant.make', { proof, for: what })).toBeNull()
        expect(await core.call('grant.make', { proof, for: what, owner: ANN })).toBeNull()
      }
    }
  })

  it("the proof is an admin's only when an admin agreed, and for an admin", async () => {
    const a = { kind: 'sandbox', sandbox: 'p9m-a' } as const
    const role = async (code: string) => { const r = await core.call('grant.use', { code }); return r.ok && r.principal.role }
    // An address that becomes the admin's after agreeing as a user
    const asUser = [await grantOf(ann(), a), await grantOf(ann(), { kind: 'creator', sandbox: 'p9m-bob' })]
    env.OIDC_ADMIN_EMAILS = `boss@x.test,${ANN}`
    for (const code of asUser) expect(await role(code)).toBe('user')
    expect(await role(await grantOf(boss(), a))).toBe('admin')
    expect(await role(await grantOf(boss(), a, BOB))).toBe('user')
    // And one who is no admin any more
    const was = await grantOf(boss(), a)
    env.OIDC_ADMIN_EMAILS = ''
    expect(await role(was)).toBe('user')
  })

  describe('for the keys', () => {
    const keys = (sandbox: string) => ({ kind: 'keys', sandbox }) as const
    const leave = async (proof: string, sandbox = 'p9m-a', owner?: string) => (await core.call('grant.make', { proof, for: keys(sandbox), ...(owner !== undefined ? { owner } : {}) }))?.code ?? null

    it('a keys grant works once, for one sandbox, and makes no token', async () => {
      const code = (await leave(ann()))!
      const [r, again] = await Promise.all([core.call('grant.keys', { code }), core.call('grant.keys', { code })])
      if (!r.ok) throw new Error('refused')
      expect(again).toEqual({ ok: false })
      expect(Object.keys(r).sort()).toEqual(['ok', 'principal', 'proof'])
      expect(r.principal).toEqual({ sub: ANN, role: 'user', via: 'token', sandbox: 'p9m-a' })
      expect(verifyProof(r.proof, createPublicKey(core.publicPem), principalCheck, now)).toMatchObject({ principal: r.principal })
      expect(await core.call('tokens.list', { proof: ann() })).toEqual([])
      // The proof gives none either, nor another grant for more than the keys
      await expect(core.call('tokens.create', { proof: r.proof, name: 'x', expiresIn: '90d', sandbox: 'p9m-a' })).rejects.toThrow(ProofRefused)
      expect(await core.call('grant.make', { proof: r.proof, for: { kind: 'sandbox', sandbox: 'p9m-a' } })).toBeNull()
      // Not for the keys again either: one after the other they would never end, whatever is revoked or signed out
      expect(await leave(r.proof)).toBeNull()
      const late = (await leave(ann()))!
      now += 15 * MIN
      expect(await core.call('grant.keys', { code: late })).toEqual({ ok: false })
    })

    it('grant.use refuses a keys grant and leaves it unused; grant.keys every other', async () => {
      const code = (await leave(ann()))!
      expect(await core.call('grant.use', { code })).toEqual({ ok: false })
      expect(await core.call('tokens.list', { proof: ann() })).toEqual([])
      expect(await core.call('grant.keys', { code })).toMatchObject({ ok: true })
      for (const what of [{ kind: 'sandbox', sandbox: 'p9m-a' }, { kind: 'creator', sandbox: null }] as const) {
        const other = await grantOf(ann(), what)
        expect(await core.call('grant.keys', { code: other })).toEqual({ ok: false })
        expect(await core.call('grant.use', { code: other })).toMatchObject({ ok: true })
      }
      expect(await core.call('grant.keys', { code: 'none' })).toEqual({ ok: false })
    })

    it('a token may leave one for a sandbox it reaches, not for another; revoked since: refused', async () => {
      const one = await core.call('tokens.create', { proof: ann(), name: 'one', expiresIn: '90d', sandbox: 'p9m-a' })
      const made = await creator(ann(), 'p9m-a')
      for (const { token, info } of [one, made]) {
        const proof = proofOf({ authorization: `Bearer ${token}` })
        expect(await leave(proof, 'p9m-b')).toBeNull()
        const [first, second] = [(await leave(proof))!, (await leave(proof))!]
        expect(await core.call('grant.keys', { code: first })).toMatchObject({ ok: true, principal: { sub: ANN, sandbox: 'p9m-a' } })
        await core.call('tokens.revoke', { proof: ann(), id: info.id })
        expect(await core.call('grant.keys', { code: second })).toEqual({ ok: false })
        await expect(leave(proof)).rejects.toThrow('revoked token')
      }
      // A creator token of no sandbox yet reaches none
      const none = await creator(ann(), null)
      expect(await leave(proofOf({ authorization: `Bearer ${none.token}` }))).toBeNull()
      expect(await leave(proofOf({ authorization: `Bearer ${await newToken(ann())}` }))).not.toBeNull()
    })

    it("an admin's, for another's sandbox: a proof of its owner, never an admin's; nobody else names an owner", async () => {
      for (const proof of [admin(), adminHere(), boss()]) {
        expect(await core.call('grant.keys', { code: (await leave(proof, 'p9m-a', ANN))! })).toMatchObject({ ok: true, principal: { sub: ANN, role: 'user', sandbox: 'p9m-a' } })
        expect(await leave(proof, 'p9m-a', '')).toBeNull()
      }
      // Its owner is off the lists: the admin still gets at the sandbox
      expect(await core.call('grant.keys', { code: (await leave(admin(), 'p9m-a', 'gone@y.test'))! })).toMatchObject({ ok: true })
      expect(await leave(bob(), 'p9m-a', ANN)).toBeNull()
      expect(await leave(proofOf({ authorization: `Bearer ${await newToken(boss())}` }), 'p9m-a', ANN)).toBeNull()
      expect(await leave((await creator(boss(), 'p9m-a')).proof, 'p9m-a', ANN)).toBeNull()
    })

    it('sign-out of everyone ends it, a sandbox that is no name makes none', async () => {
      const code = (await leave(ann()))!
      expect(await core.call('signOutAll', { proof: adminHere() })).not.toBeNull()
      expect(await core.call('grant.keys', { code })).toEqual({ ok: false })
      now += 2000
      for (const sandbox of ['', 'P9m', 'a/b', undefined, null, 1] as string[]) expect((await core.call('grant.make', { proof: ann(), for: keys(sandbox) }))).toBeNull()
    })
  })

  it('a sandbox that is no name makes no grant: an empty one would be a token without a limit', async () => {
    for (const sandbox of ['', 'P9m', 'a/b', undefined, null, 1] as string[]) {
      expect(await core.call('grant.make', { proof: ann(), for: { kind: 'sandbox', sandbox } })).toBeNull()
      if (sandbox !== null) expect(await core.call('grant.make', { proof: ann(), for: { kind: 'creator', sandbox } })).toBeNull()
    }
    expect(await core.call('grant.make', { proof: ann(), for: { kind: 'other', sandbox: null } as never })).toBeNull()
  })

  it('too many waiting: null, for that user only', async () => {
    const a = { kind: 'sandbox', sandbox: 'p9m-a' } as const
    const proof = ann()
    for (let i = 0; i < 100; i++) await grantOf(proof, a)
    expect(await core.call('grant.make', { proof, for: a })).toBeNull()
    expect(await core.call('grant.make', { proof: bob(), for: a })).not.toBeNull()
  })

  it('a list that is full: the grant gives nothing, and the old token goes on', async () => {
    const old = await creator(ann(), 'p9m-a')
    const file = path.join(env.LOGIN_DATA_DIR!, 'access-tokens.json')
    const list = JSON.parse(fs.readFileSync(file, 'utf8'))
    list[0].sandboxes = Array.from({ length: CREATOR_MAX }, (_, i) => `p9m-n${i}`)
    fs.writeFileSync(file, JSON.stringify(list))
    const use = async (sandbox: string | null) => core.call('grant.use', { code: await grantOf(ann(), { kind: 'creator', sandbox }), replaces: old.token })
    expect(await use('p9m-more')).toEqual({ ok: false })
    expect(bearer(old.token).signedIn).toBe(true)
    expect((await use('p9m-n1')).ok).toBe(true)
  })

  it('an owner taken off the lists after agreeing gets no token', async () => {
    const code = await grantOf(ann(), { kind: 'creator', sandbox: null })
    env.OIDC_ALLOWED_DOMAINS = 'other.test'
    expect(await core.call('grant.use', { code })).toEqual({ ok: false })
    expect(await core.call('tokens.list', { proof: admin() })).toEqual([])
  })
})

describe('tokens', () => {
  it("one's own; the admin sees and revokes all", async () => {
    await newToken(ann()); await newToken(bob())
    const mine = await core.call('tokens.list', { proof: ann() })
    expect(mine.map(t => t.owner)).toEqual([ANN])
    expect(JSON.stringify(mine)).not.toContain('hash')
    expect((await core.call('tokens.list', { proof: admin() })).map(t => t.owner)).toEqual([ANN, BOB])
    expect(await core.call('tokens.revoke', { proof: bob(), id: mine[0].id })).toBeNull()
    expect(await core.call('tokens.revoke', { proof: admin(), id: mine[0].id })).toEqual({ sandboxes: [] })
    expect(await core.call('tokens.list', { proof: ann() })).toEqual([])
  })

  it('tokens.revoke names the sandboxes of a creator token', async () => {
    const { info } = await creator(ann(), 'p9m-a')
    expect(await core.call('tokens.revoke', { proof: ann(), id: info.id })).toEqual({ sandboxes: ['p9m-a'] })
  })

  it('tokens.addSandbox: the token itself or its owner, nobody else', async () => {
    const mine = await creator(ann(), null), other = await creator(ann(), null)
    const add = (proof: string, sandbox: string, tokenId = mine.info.id) => core.call('tokens.addSandbox', { proof, tokenId, sandbox })
    expect(await add(mine.proof, 'p9m-1')).toBe(true)
    expect(await add(ann(), 'p9m-2')).toBe(true)
    expect(await add(ann(), 'p9m-2')).toBe(true)
    const scoped = proofOf({ authorization: `Bearer ${await newToken(ann(), 'p9m-a')}` })
    for (const proof of [bob(), admin(), other.proof, scoped]) expect(await add(proof, 'p9m-3')).toBe(false)
    expect(who(bearer(mine.token))?.creator).toEqual(['p9m-1', 'p9m-2'])
    // Not a creator token, or gone
    const personal = await core.call('tokens.create', { proof: ann(), name: 'a', expiresIn: '90d', sandbox: null })
    expect(await add(ann(), 'p9m-3', personal.info.id)).toBe(false)
    await core.call('tokens.revoke', { proof: ann(), id: mine.info.id })
    expect(await add(ann(), 'p9m-3')).toBe(false)
    await expect(add(mine.proof, 'p9m-3')).rejects.toThrow(ProofRefused)
  })

  it('tokens.addSandbox: not to an expired token, not a name that is none, not past what a proof may carry', async () => {
    const { info } = await creator(ann(), 'p9m-a')
    const add = (sandbox: string) => core.call('tokens.addSandbox', { proof: ann(), tokenId: info.id, sandbox })
    for (const bad of ['', 'P9m-A', '../x', 'a b', undefined as unknown as string]) expect(await add(bad)).toBe(false)
    const file = path.join(env.LOGIN_DATA_DIR!, 'access-tokens.json')
    const list = JSON.parse(fs.readFileSync(file, 'utf8'))
    list[0].sandboxes = Array.from({ length: CREATOR_MAX - 1 }, (_, i) => `p9m-n${i}`)
    fs.writeFileSync(file, JSON.stringify(list))
    expect(await add('p9m-last')).toBe(true)
    expect(await add('p9m-over')).toBe(false)
    expect(await add('p9m-last')).toBe(true)
    now += 91 * 86_400_000
    expect(await add('p9m-last')).toBe(false)
  })

  it('a limited token gets nothing past its limit: no other token, no grant, no SSH key', async () => {
    const mine = await core.call('sshKeys.add', { proof: ann(), key: KEY })
    const made = await creator(ann(), 'p9m-a')
    const scoped = await core.call('tokens.create', { proof: ann(), name: 's', expiresIn: '90d', sandbox: 'p9m-a' })
    const whole = await core.call('tokens.create', { proof: ann(), name: 'w', expiresIn: '90d', sandbox: null })
    for (const { token, info } of [made, scoped]) {
      const proof = proofOf({ authorization: `Bearer ${token}` })
      await expect(core.call('tokens.create', { proof, name: 'x', expiresIn: 'never', sandbox: null })).rejects.toThrow(ProofRefused)
      expect(await core.call('grant.make', { proof, for: { kind: 'creator', sandbox: null } })).toBeNull()
      await expect(core.call('sshKeys.add', { proof, key: KEY })).rejects.toThrow(ProofRefused)
      await expect(core.call('sshKeys.list', { proof })).rejects.toThrow(ProofRefused)
      await expect(core.call('sshKeys.remove', { proof, id: 'info' in mine ? mine.info.id : '' })).rejects.toThrow(ProofRefused)
      expect((await core.call('tokens.list', { proof })).map(t => t.id)).toEqual([info.id])
      expect(await core.call('tokens.revoke', { proof, id: whole.info.id })).toBeNull()
      expect(await core.call('tokens.revoke', { proof, id: info.id })).not.toBeNull()
    }
    expect(bearer(whole.token).signedIn).toBe(true)
  })

  it('tokens.create: a sandbox that is no name is refused, never taken for none', async () => {
    for (const sandbox of ['', 'P9m', undefined] as string[]) {
      await expect(core.call('tokens.create', { proof: ann(), name: 'x', expiresIn: '90d', sandbox })).rejects.toThrow(CallRefused)
    }
  })

  it('a stored token with an empty sandbox is limited to nothing, not to everything', async () => {
    const token = await newToken(ann(), 'p9m-a')
    const file = path.join(env.LOGIN_DATA_DIR!, 'access-tokens.json')
    const list = JSON.parse(fs.readFileSync(file, 'utf8'))
    const as = (sandbox: unknown) => { fs.writeFileSync(file, JSON.stringify([{ ...list[0], sandbox }])); return who(bearer(token)) }
    expect(as('')).toHaveProperty('sandbox', '')
    for (const none of [null, undefined]) expect(as(none)).not.toHaveProperty('sandbox')
  })

  it("tokens.create for another owner: an admin's proof and one sandbox only", async () => {
    const make = (proof: string, owner: string, sandbox: string | null) => core.call('tokens.create', { proof, name: 'export', expiresIn: 'never', sandbox, owner })
    for (const proof of [admin(), adminHere(), boss()]) {
      const { token, info } = await make(proof, ANN, 'p9m-a')
      expect(info).toMatchObject({ owner: ANN, sandbox: 'p9m-a', expires_at: null })
      expect(who(bearer(token))).toEqual({ sub: ANN, role: 'user', via: 'token', tokenId: info.id, sandbox: 'p9m-a' })
      await expect(make(proof, ANN, null)).rejects.toThrow(CallRefused)
      await expect(make(proof, '', 'p9m-a')).rejects.toThrow(CallRefused)
    }
    const bossToken = proofOf({ authorization: `Bearer ${await newToken(boss())}` })
    for (const proof of [bob(), ann(), bossToken]) await expect(make(proof, ANN, 'p9m-a')).rejects.toThrow(ProofRefused)
  })

  it('a proof from before "sign everyone out", or of a token that is gone, changes nothing that lasts', async () => {
    const key = await core.call('sshKeys.add', { proof: ann(), key: KEY })
    const keyId = 'info' in key ? key.info.id : ''
    const kept = await core.call('tokens.create', { proof: ann(), name: 'k', expiresIn: '90d', sandbox: null })
    const made = await creator(ann(), 'p9m-a')
    const gone = await core.call('tokens.create', { proof: ann(), name: 'g', expiresIn: '90d', sandbox: null })
    const ofGone = proofOf({ authorization: `Bearer ${gone.token}` })
    await core.call('tokens.revoke', { proof: ann(), id: gone.info.id })
    const before = ann(), adminBefore = adminHere()
    const files = () => ['access-tokens.json', 'ssh-keys.json'].map(f => fs.readFileSync(path.join(env.LOGIN_DATA_DIR!, f), 'utf8'))
    const writes = async (proof: string) => {
      const was = files()
      const calls: Array<() => Promise<unknown>> = [
        () => core.call('tokens.create', { proof, name: 'x', expiresIn: '90d', sandbox: null }),
        () => core.call('tokens.revoke', { proof, id: kept.info.id }),
        () => core.call('tokens.addSandbox', { proof, tokenId: made.info.id, sandbox: 'p9m-b' }),
        () => core.call('grant.make', { proof, for: { kind: 'creator', sandbox: null } }),
        () => core.call('sshKeys.add', { proof, key: KEY }),
        () => core.call('sshKeys.remove', { proof, id: keyId }),
        () => core.call('signOutAll', { proof }),
      ]
      for (const c of calls) await expect(c()).rejects.toThrow(ProofRefused)
      expect(files()).toEqual(was)
    }
    await writes(ofGone)
    now += 1000
    await core.call('signOutAll', { proof: adminHere() })
    await writes(before)
    await writes(adminBefore)
    // Reading goes on until the proof ends; a new sign-in writes again
    expect(await core.call('sshKeys.list', { proof: before })).toHaveLength(1)
    now += 1000
    expect((await core.call('tokens.create', { proof: ann(), name: 'x', expiresIn: '90d', sandbox: null })).info.owner).toBe(ANN)
  })

  it.each([['in time', 0], ['by a clock that was an hour ahead', 60 * MIN]])('"sign everyone out", %s: earlier proofs of tokens and of ADMIN_TOKEN still write, a session\'s does not', async (_n, ahead) => {
    const write = (proof: string) => core.call('tokens.create', { proof, name: 'x', expiresIn: '90d', sandbox: null })
    const ofToken = proofOf({ authorization: `Bearer ${await newToken(ann())}` })
    const ofAdminToken = admin(), scripts = core.scriptProof()
    const sessions = [ann(), adminHere()]
    now += 1000 + ahead
    await core.call('signOutAll', { proof: adminHere() })
    now -= ahead
    for (const [proof, owner] of [[ofToken, ANN], [ofAdminToken, 'admin'], [scripts, 'admin']]) expect((await write(proof)).info.owner).toBe(owner)
    for (const proof of sessions) await expect(write(proof)).rejects.toThrow(/signed out/)
  })

  it('signing out of one browser: a proof given just before still counts for its 60 seconds', async () => {
    const s = session(ANN), proof = proofOf({ session: s })
    await core.call('signOut', { session: s })
    expect((await core.call('tokens.create', { proof, name: 'x', expiresIn: '90d', sandbox: null })).info.owner).toBe(ANN)
  })

  it('a refused proof says nothing of itself', async () => {
    const err = await core.call('tokens.list', { proof: 'secret-text' }).catch(e => e)
    expect(err).toBeInstanceOf(ProofRefused)
    expect(err.status).toBe(401)
    expect(`${err.message} ${JSON.stringify(err)}`).not.toContain('secret-text')
  })
})

describe('SSH keys', () => {
  it("one's own: added, listed, signed for the executor, removed", async () => {
    const r = await core.call('sshKeys.add', { proof: ann(), key: KEY, name: 'laptop' })
    if (!('info' in r)) throw new Error()
    expect(await core.call('sshKeys.add', { proof: ann(), key: KEY })).toMatchObject({ status: 409 })
    expect(await core.call('sshKeys.add', { proof: ann(), key: 'nope' })).toMatchObject({ status: 400 })
    expect(await core.call('sshKeys.list', { proof: ann() })).toEqual([r.info])
    expect(await core.call('sshKeys.list', { proof: admin() })).toEqual([])
    const signed = async (owner: string) => verifyKeys(await core.call('sshKeys.signed', { owner }), createPublicKey(core.publicPem), now)
    expect(await signed(ANN)).toEqual({ owner: ANN, lines: [`${KEY.split(' ').slice(0, 2).join(' ')} laptop`] })
    expect(await signed(BOB)).toEqual({ owner: BOB, lines: [] })
    expect(await core.call('sshKeys.remove', { proof: bob(), id: r.info.id })).toBe(false)
    expect(await core.call('sshKeys.remove', { proof: ann(), id: r.info.id })).toBe(true)
    expect(await signed(ANN)).toEqual({ owner: ANN, lines: [] })
  })
})

it("the scripts' proof is the admin's", () => {
  expect(verifyProof(core.scriptProof(), createPublicKey(core.publicPem), principalCheck, now)).toEqual({ principal: { sub: 'admin', role: 'admin', via: 'admin-token' }, exp: S + 60 })
})

it('its files: in LOGIN_DATA_DIR, unless ACCESS_TOKENS_FILE and SSH_KEYS_FILE say otherwise', async () => {
  await newToken(ann())
  await core.call('sshKeys.add', { proof: ann(), key: KEY })
  await core.call('signOut', { session: session(ANN) })
  expect(fs.readdirSync(env.LOGIN_DATA_DIR!).sort()).toEqual(['access-tokens.json', 'sessions.json', 'ssh-keys.json'])
  env.ACCESS_TOKENS_FILE = path.join(env.LOGIN_DATA_DIR!, 'other.json')
  await newToken(ann())
  expect(JSON.parse(fs.readFileSync(env.ACCESS_TOKENS_FILE, 'utf8'))).toHaveLength(1)
})

it('its lists are on the disk before it answers, for its own user only', async () => {
  const synced = vi.spyOn(fs, 'fsyncSync')
  try {
    for (const [file, write] of [['access-tokens.json', () => newToken(ann())], ['ssh-keys.json', () => core.call('sshKeys.add', { proof: ann(), key: KEY })]] as const) {
      synced.mockClear()
      await write()
      expect(synced).toHaveBeenCalled()
      expect(fs.statSync(path.join(env.LOGIN_DATA_DIR!, file)).mode & 0o777).toBe(0o600)
    }
  } finally { synced.mockRestore() }
})

it('no credential reaches a log line', async () => {
  const lines: unknown[] = []
  const spies = (['log', 'warn', 'error', 'info'] as const).map(k => vi.spyOn(console, k).mockImplementation((...a) => { lines.push(...a) }))
  try {
    const token = await newToken(ann()), s = session(ANN), code = await grantOf(ann(), { kind: 'creator', sandbox: null })
    const r = await core.call('grant.use', { code, replaces: token })
    await core.call('adminSignIn', { user: 'root', password: 'hunter2', address: '1.2.3.4', site: 'admin' })
    await core.call('oidc.finish', { site: 'user', query: '?code=the-code&state=other', flow: (await core.call('oidc.begin', { site: 'user' })).flow })
    await core.call('signOut', { session: s })
    for (const secret of [token, s, code, 'hunter2', 'the-code', r.ok ? r.token : '-', r.ok ? r.proof : '-']) expect(lines.join('\n')).not.toContain(secret)
  } finally { spies.forEach(x => x.mockRestore()) }
})
