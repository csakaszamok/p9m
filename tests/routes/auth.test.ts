import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import path from 'node:path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('APP_SIGNOUTS_FILE', path.join(process.env.AUDIT_DIR!, '..', 'auth-test-signouts.json'))
vi.stubEnv('HUB_NAMES_FILE', path.join(process.env.AUDIT_DIR!, '..', 'auth-test-names.json'))
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('ADMIN_USER', 'admin')
vi.stubEnv('ADMIN_PASSWORD', 'pw')
vi.stubEnv('ADMIN_LOGIN', 'on')
vi.stubEnv('OIDC_ISSUER', 'https://accounts.example.com')
vi.stubEnv('OIDC_CLIENT_ID', 'cid')
vi.stubEnv('OIDC_CLIENT_SECRET', 'csecret')

let claims: Record<string, unknown> = {}
vi.mock('openid-client', () => ({
  discovery: vi.fn(async () => ({ issuer: 'mock' })),
  allowInsecureRequests: Symbol('insecure'),
  randomPKCECodeVerifier: () => 'verifier',
  calculatePKCECodeChallenge: async () => 'challenge',
  randomState: () => 'state-1',
  randomNonce: () => 'nonce-1',
  buildAuthorizationUrl: (_c: unknown, p: Record<string, string>) => new URL(`https://accounts.example.com/auth?${new URLSearchParams(p)}`),
  authorizationCodeGrant: vi.fn(async (_c: unknown, url: URL, checks: { expectedState: string }) => {
    if (url.searchParams.get('state') !== checks.expectedState) throw new Error('state mismatch')
    return { claims: () => claims }
  })
}))

const { getCookie } = await import('../../services/cookies')
const { readSession } = await import('../helpers/readSession')
const { signNext } = await import('../../services/appAccess/sign')
const loginPost = (await import('../../routes/login/POST')).default
const logout = (await import('../../routes/logout/POST')).default
const oidcStart = (await import('../../routes/auth/oidc/GET')).default
const callback = (await import('../../routes/auth/callback/GET')).default
const loginPage = (await import('../../routes/login/GET')).default
const { createHubSession, createSession } = await import('../../services/session')
const { hubViewer } = await import('../../services/hub/session')
const { pageSession } = await import('../../services/ui/layout')
const { appCookieValue, APP_COOKIE } = await import('../../services/appAccess/sign')
const { decide } = await import('../../services/appAccess/decide')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { CallRefused } = await import('../../services/login/ops')
const { tempAuditLog } = await import('../helpers/auditLog')
/** Another login service for one test: these calls answered so, the others by the setup's */
async function withCalls(calls: Record<string, (a: never) => unknown>, run: () => Promise<void>) {
  const usual = { ...login(), proveNow: proverForTests()! }
  setLoginForTests({ ...usual, call: (async (op: string, a: never) => calls[op] ? calls[op](a) : usual.call(op as never, a)) as never })
  try { await run() } finally { setLoginForTests(usual) }
}

const cookieValue = (res: Response, name: string) =>
  res.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1)

const form = (fields: Record<string, string>, origin = 'http://p9m.lvh.me') =>
  new Request('http://p9m.lvh.me/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, host: 'p9m.lvh.me' },
    body: new URLSearchParams(fields).toString()
  })

describe('admin login', () => {
  it('signs the admin in and redirects home', async () => {
    const res = await loginPost(form({ username: 'admin', password: 'pw' }))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')
    expect(readSession(cookieValue(res, 'p9m_session'))).toMatchObject({ sub: 'admin', role: 'admin' })
  })

  it('sends wrong credentials and cross-site posts back to the login page', async () => {
    const bad = await loginPost(form({ username: 'admin', password: 'nope' }))
    expect(bad.headers.get('location')).toBe('/login?error=Invalid%20username%20or%20password')
    expect(bad.headers.getSetCookie()).toEqual([])
    const csrf = await loginPost(form({ username: 'admin', password: 'pw' }, 'http://evil.example'))
    expect(csrf.status).toBe(403)
  })

  it('after signing in for a sandbox app (p9m_next): back to /auth/app/start, and the cookie cleared', async () => {
    const req = form({ username: 'admin', password: 'pw' })
    req.headers.set('cookie', `p9m_next=${signNext('/auth/app/start?rd=https%3A%2F%2Fshop-web.lvh.me%2F')}`)
    const res = await loginPost(req)
    expect(res.headers.get('location')).toBe('/auth/app/start?rd=https%3A%2F%2Fshop-web.lvh.me%2F')
    expect(res.headers.getSetCookie().some(c => /^p9m_next=;.*Max-Age=0/.test(c))).toBe(true)
    // Anything else in it: home, as without it
    const other = form({ username: 'admin', password: 'pw' })
    other.headers.set('cookie', `p9m_next=${encodeURIComponent('https://evil.example/')}`)
    expect((await loginPost(other)).headers.get('location')).toBe('/')
  })

  it('logging out records the sign-out (it ends the app cookies), also for an idle-expired session', async () => {
    const fs = await import('node:fs'); const os = await import('node:os')
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    const { _resetSignOuts, signedOutAt } = await import('../../services/appAccess/signouts')
    _resetSignOuts()
    const at = (cookie?: string) => new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', ...(cookie ? { cookie } : {}) } })
    let res = await logout(at())
    expect(res.status).toBe(303)
    expect(signedOutAt('carol@example.com')).toBeNull()
    // Made 2 h ago: past the 30 min idle timeout, still signed
    const before = Date.now()
    res = await logout(at(`p9m_session=${createSession('Carol@example.com', 'user', Date.now() - 2 * 3600_000)}`))
    expect(res.status).toBe(303)
    expect(res.headers.getSetCookie()[0]).toMatch(/^p9m_session=; .*Max-Age=0/)
    expect(signedOutAt('carol@example.com')).toBeGreaterThanOrEqual(before)
  })
  it("the Claude session page's Sign out: back to that page after the next sign-in; any other next is left out", async () => {
    const { nextAfterSignIn } = await import('../../services/appAccess/start')
    const out = (next: string) => logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ next }) }))
    let res = await out('/desktop/choose?id=M1EB0CWuKWpW4368rTGAPkQSN30hTSes')
    expect(res.status).toBe(303)
    const next = res.headers.getSetCookie().find(c => c.startsWith('p9m_next='))!
    expect(nextAfterSignIn(new Request('http://p9m.lvh.me/', { headers: { cookie: next.split(';')[0] } }))).toBe('/desktop/choose?id=M1EB0CWuKWpW4368rTGAPkQSN30hTSes')
    for (const bad of ['https://evil.test/', '//evil.test/desktop/choose?id=a', '/desktop/choose?id=a&x=1', '/settings', '/desktop/choose?id=a%0d']) {
      res = await out(bad)
      expect(res.headers.getSetCookie().some(c => c.startsWith('p9m_next='))).toBe(false)
    }
  })
  it("logout ends this session only: the user's other browser stays signed in, their Hub session and app cookies end", async () => {
    vi.stubEnv('HUB_ENABLED', 'true')
    const minuteAgo = Date.now() - 60_000
    const [here, there] = [createSession('dora@example.com', 'user', minuteAgo), createSession('dora@example.com', 'user', minuteAgo)]
    const on = (session: string) => new Request('http://p9m.lvh.me/', { headers: { host: 'p9m.lvh.me', cookie: `p9m_session=${session}` } })
    const hub = new Request('http://hub.lvh.me/', { headers: { host: 'hub.lvh.me', cookie: `p9m_hub=${createHubSession('dora@example.com', null, minuteAgo)}` } })
    const app = async () => (await decide({ host: 'shop.lvh.me', proto: 'http', uri: '/', cookie: `${APP_COOKIE}=${appCookieValue('shop.lvh.me', { sub: 'dora@example.com', role: 'user' }, minuteAgo)}` },
      { access: async () => ({ sandbox: 'p9m-shop', owner: 'dora@example.com', access: 'owner' }) })).status
    expect([pageSession(on(here))?.sub, pageSession(on(there))?.sub, (await hubViewer(hub))?.sub, await app()]).toEqual(['dora@example.com', 'dora@example.com', 'dora@example.com', 200])
    const res = await logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', cookie: `p9m_session=${here}` } }))
    expect(res.status).toBe(303)
    // A copy of the cookie taken before the logout is refused after it
    expect(pageSession(on(here))).toBeNull()
    expect(pageSession(on(there))?.sub).toBe('dora@example.com')
    expect(await hubViewer(hub)).toBeNull()
    expect(await app()).toBe(302)
    vi.stubEnv('HUB_ENABLED', '')
  })

  it('a copy of a cookie that is over signs nobody out again', async () => {
    const { signedOutAt } = await import('../../services/appAccess/signouts')
    const post = (session: string) => logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', cookie: `p9m_session=${session}` } }))
    const old = createSession('erik@example.com', 'user', Date.now() - 60_000)
    await post(old)
    const at = signedOutAt('erik@example.com')
    await new Promise(r => setTimeout(r, 5))
    expect((await post(old)).status).toBe(303)
    expect(signedOutAt('erik@example.com')).toBe(at)
  })

  it('logout, the login service down: the audit log still names who tried', async () => {
    const log = tempAuditLog()
    try {
      await withCalls({ signOut: () => { throw new LoginDownError() } }, async () => {
        await expect(logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', cookie: `p9m_session=${createSession('gina@example.com', 'user')}` } }))).rejects.toBeInstanceOf(LoginDownError)
      })
      expect((await log.events()).map(e => [e.action, e.outcome, e.actor.sub])).toEqual([['logout', 'failed', 'gina@example.com']])
    } finally { log.close() }
  })

  it("logout: the audit log names who, also past the idle time; one too long is nobody's", async () => {
    const log = tempAuditLog()
    const post = (session: string) => logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', cookie: `p9m_session=${session}` } }))
    try {
      await post(createSession('admin', 'admin'))
      await post(createSession('fred@example.com', 'user', Date.now() - 2 * 3600_000))
      await withCalls({ signOut: () => { throw new CallRefused('session: too long') } }, async () => {
        const res = await post('x'.repeat(17_000))
        expect([res.status, res.headers.getSetCookie()[0]]).toEqual([303, expect.stringMatching(/^p9m_session=;/)])
      })
      expect((await log.events()).map(e => [e.action, e.actor])).toEqual([
        ['logout', { sub: 'admin', role: 'admin', via: 'session' }], ['logout', { sub: 'fred@example.com', role: 'user', via: 'session' }], ['logout', { sub: 'anonymous' }],
      ])
    } finally { log.close() }
  })

  it('logout while the login service is down: a 503 and no cleared cookie, but the app cookies are over already', async () => {
    const { signedOutAt } = await import('../../services/appAccess/signouts')
    await withCalls({ signOut: () => { throw new LoginDownError() } }, async () => {
      await expect(logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', cookie: `p9m_session=${createSession('gina@example.com', 'user')}` } }))).rejects.toBeInstanceOf(LoginDownError)
    })
    expect(signedOutAt('gina@example.com')).not.toBeNull()
  })

  it('logs out by clearing the cookie', async () => {
    const res = await logout(new Request('http://p9m.lvh.me/logout', { method: 'POST', headers: { origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' } }))
    expect(res.status).toBe(303)
    expect(res.headers.getSetCookie()[0]).toMatch(/^p9m_session=; .*Max-Age=0/)
  })
})

describe('a refused admin sign-in', () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => { log = tempAuditLog(); vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { log.close(); vi.restoreAllMocks(); vi.stubEnv('ADMIN_LOGIN', 'on') })
  const from = (address: string, fields: Record<string, string>) => { const r = form(fields); r.headers.set('x-p9m-client-ip', address); return loginPost(r) }
  const said = (res: Response) => decodeURIComponent(res.headers.get('location')!.replace('/login?error=', ''))

  it("a refused admin sign-in: today's text and audit event for off, throttled and bad password", async () => {
    vi.stubEnv('ADMIN_LOGIN', 'off')
    expect(said(await from('203.0.113.1', { username: 'admin', password: 'pw' }))).toBe('Administrator sign-in is turned off')
    vi.stubEnv('ADMIN_LOGIN', 'on')
    for (let i = 0; i < 5; i++) expect(said(await from('203.0.113.2', { username: 'admin', password: 'hunter2' }))).toBe('Invalid username or password')
    expect(said(await from('203.0.113.2', { username: 'admin', password: 'pw' }))).toBe('Too many failed sign-ins: try again in 1 minute')
    expect(said(await from('203.0.113.3', { username: 'typed-here', password: 'x' }))).toBe('Invalid username or password')
    const evs = await log.events()
    const denied = (ip: string, why: string, actor: object = { sub: 'admin', via: 'session' }) => ['login.admin', 'denied', actor, ip, why]
    expect(evs.map(e => [e.action, e.outcome, e.actor, e.ip, e.detail?.why])).toEqual([
      denied('203.0.113.1', 'off'), ...Array(5).fill(denied('203.0.113.2', 'bad password')), denied('203.0.113.2', 'throttled'), denied('203.0.113.3', 'unknown user', { sub: 'anonymous' }),
    ])
    expect(await log.text()).not.toMatch(/hunter2|typed-here/)
  })

  it("failures on the Hub's sign-in count on Purgatorium's own, for that address only", async () => {
    vi.stubEnv('HUB_ENABLED', 'true')
    vi.stubEnv('HUB_ALLOWED_DOMAINS', 'example.com')
    const { handleHub } = await import('../../services/hub/router')
    const onHub = async (address: string, password: string) => handleHub(new Request('http://hub.lvh.me/login', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://hub.lvh.me', host: 'hub.lvh.me', 'x-p9m-client-ip': address }, body: new URLSearchParams({ username: 'admin', password }).toString(),
    }))
    try {
      for (let i = 0; i < 5; i++) expect(said(await onHub('203.0.113.6', 'wrong'))).toBe('Invalid username or password')
      expect(said(await from('203.0.113.6', { username: 'admin', password: 'pw' }))).toBe('Too many failed sign-ins: try again in 1 minute')
      const other = await onHub('203.0.113.7', 'pw')
      expect([other.status, other.headers.get('location'), cookieValue(other, 'p9m_hub')]).toEqual([303, '/', expect.stringMatching(/./)])
    } finally { vi.stubEnv('HUB_ENABLED', '') }
  })

  it('a password too long for the login service: as a wrong one', async () => {
    await withCalls({ adminSignIn: () => { throw new CallRefused('password: too long') } }, async () => {
      expect(said(await from('203.0.113.4', { username: 'admin', password: 'x'.repeat(20_000) }))).toBe('Invalid username or password')
      expect(said(await from('203.0.113.4', { username: 'y'.repeat(20_000), password: 'pw' }))).toBe('Invalid username or password')
    })
    expect((await log.events()).map(e => [e.actor.sub, e.detail?.why])).toEqual([['admin', 'bad password'], ['anonymous', 'unknown user']])
  })

  it('an answer that was lost: LoginDownError (a 503), asked once, no session and no event', async () => {
    const adminSignIn = vi.fn(() => { throw new LoginDownError() })
    const finish = vi.fn(() => { throw new LoginDownError() })
    await withCalls({ adminSignIn, 'oidc.finish': finish }, async () => {
      await expect(from('203.0.113.5', { username: 'admin', password: 'pw' })).rejects.toBeInstanceOf(LoginDownError)
      await expect(callback(new Request('http://p9m.lvh.me/auth/callback?code=a&state=b'))).rejects.toBeInstanceOf(LoginDownError)
    })
    expect([adminSignIn.mock.calls.length, finish.mock.calls.length]).toEqual([1, 1])
    expect(await log.events()).toEqual([])
  })
})

describe('the sign-in page', () => {
  const page = async (host = 'p9m.lvh.me') => (await loginPage(new Request(`http://${host}/login`, { headers: { host } }))).text()
  it("shows what the login service has turned on, asked once; the admin's form not on the users' address", async () => {
    vi.stubEnv('USER_HOST', 'sbx.lvh.me')
    const info = vi.fn(() => ({ oidc: true, provider: 'Corp <SSO>', adminLogin: true, idleTimeout: 60 }))
    try {
      await withCalls({ info }, async () => {
        const text = await page()
        expect(text).toContain('Sign in with Corp &lt;SSO&gt;')
        expect(text).toContain('Administrator sign-in')
        expect(info).toHaveBeenCalledOnce()
        expect(await page('sbx.lvh.me')).not.toContain('Administrator sign-in')
      })
      await withCalls({ info: () => ({ oidc: false, provider: 'x', adminLogin: false, idleTimeout: null }) }, async () => {
        expect(await page()).toContain('No sign-in method is on')
        expect((await oidcStart(new Request('http://p9m.lvh.me/auth/oidc'))).headers.get('location')).toBe('/login')
      })
    } finally { vi.stubEnv('USER_HOST', 'off') }
  })
})

describe('OIDC login', () => {
  beforeEach(() => { claims = { email: 'Alice@Example.com', email_verified: true } })

  async function start() {
    const res = await oidcStart(new Request('http://p9m.lvh.me/auth/oidc'))
    expect(res.status).toBe(302)
    const target = new URL(res.headers.get('location')!)
    expect(target.searchParams.get('redirect_uri')).toBe('http://p9m.lvh.me/auth/callback')
    expect(target.searchParams.get('code_challenge_method')).toBe('S256')
    return cookieValue(res, 'p9m_oidc')!
  }
  const cb = (flow: string | undefined, state = 'state-1') =>
    callback(new Request(`http://p9m.lvh.me/auth/callback?code=abc&state=${state}`, { headers: flow ? { cookie: `p9m_oidc=${flow}` } : {} }))

  it('creates a user session from a verified email', async () => {
    const res = await cb(await start())
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')
    expect(readSession(cookieValue(res, 'p9m_session'))).toMatchObject({ sub: 'alice@example.com', role: 'user' })
    expect(res.headers.getSetCookie().some(c => /^p9m_oidc=; .*Max-Age=0/.test(c))).toBe(true)
  })

  it('signed in for a sandbox app (p9m_next): back to /auth/app/start', async () => {
    const flow = await start()
    const res = await callback(new Request('http://p9m.lvh.me/auth/callback?code=abc&state=state-1', { headers: { cookie: `p9m_oidc=${flow}; p9m_next=${signNext('/auth/app/start?rd=x')}` } }))
    expect(res.headers.get('location')).toBe('/auth/app/start?rd=x')
    expect(res.headers.getSetCookie().some(c => /^p9m_next=;.*Max-Age=0/.test(c))).toBe(true)
  })

  // A workshop: everyone behind one company address. Failed Google sign-ins (a wrong account, a cancelled or
  // expired flow) and failed admin passwords from that address must not lock the others out of Google sign-in:
  // a callback cannot be guessed (the provider's code, bound to the browser's flow cookie)
  it('failed sign-ins from a shared address never refuse a valid Google sign-in from it', async () => {
    const room = (flow: string | undefined, state = 'state-1') =>
      callback(new Request(`http://p9m.lvh.me/auth/callback?code=abc&state=${state}`, { headers: { 'x-p9m-client-ip': '198.51.100.7', ...(flow ? { cookie: `p9m_oidc=${flow}` } : {}) } }))
    for (let i = 0; i < 12; i++) await room(await start(), 'other-state')
    const pw = form({ username: 'admin', password: 'nope' })
    pw.headers.set('x-p9m-client-ip', '198.51.100.7')
    for (let i = 0; i < 6; i++) await loginPost(pw.clone())
    const res = await room(await start())
    expect(res.headers.get('location')).toBe('/')
    expect(readSession(cookieValue(res, 'p9m_session'))).toMatchObject({ sub: 'alice@example.com' })
  })

  it('rejects missing flow, bad state, no email and unverified email', async () => {
    for (const res of [
      await cb(undefined),
      await cb(await start(), 'other-state'),
      await (async () => { claims = { email_verified: true }; return cb(await start()) })(),
      await (async () => { claims = { email: 'x@y.z', email_verified: false }; return cb(await start()) })()
    ]) {
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toMatch(/^\/login\?error=/)
      expect(cookieValue(res, 'p9m_session')).toBeUndefined()
    }
  })

  it('refuses an account that is not on OIDC_ALLOWED_DOMAINS / OIDC_ALLOWED_EMAILS, and says why', async () => {
    vi.stubEnv('OIDC_ALLOWED_DOMAINS', 'example.com')
    try {
      claims = { email: 'mallory@gmail.com', email_verified: true }
      const res = await cb(await start())
      expect(res.status).toBe(303)
      expect(decodeURIComponent(res.headers.get('location')!)).toContain('mallory@gmail.com) may not sign in here')
      expect(cookieValue(res, 'p9m_session')).toBeUndefined()
      claims = { email: 'Alice@Example.com', email_verified: true }
      expect(readSession(cookieValue(await cb(await start()), 'p9m_session'))).toMatchObject({ sub: 'alice@example.com' })
    } finally { vi.stubEnv('OIDC_ALLOWED_DOMAINS', '') }
  })

  it('with USER_HOST, the callback comes back to the host the sign-in started on; a user on the admin\'s is sent to theirs', async () => {
    vi.stubEnv('USER_HOST', 'sbx.lvh.me')
    vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@example.com')
    try {
      const startOn = async (host: string) => {
        const res = await oidcStart(new Request(`http://${host}/auth/oidc`, { headers: { host } }))
        return { flow: cookieValue(res, 'p9m_oidc')!, redirect: new URL(res.headers.get('location')!).searchParams.get('redirect_uri') }
      }
      const cbOn = (host: string, flow: string) =>
        callback(new Request(`http://${host}/auth/callback?code=abc&state=state-1`, { headers: { host, cookie: `p9m_oidc=${flow}` } }))
      const user = await startOn('sbx.lvh.me')
      expect(user.redirect).toBe('http://sbx.lvh.me/auth/callback')
      claims = { email: 'bob@example.com', email_verified: true }
      expect(readSession(cookieValue(await cbOn('sbx.lvh.me', user.flow), 'p9m_session'))).toMatchObject({ sub: 'bob@example.com', role: 'user' })
      // On the admin's address: no session, on to the users' sign-in
      const there = await startOn('p9m.lvh.me')
      expect(there.redirect).toBe('http://p9m.lvh.me/auth/callback')
      const res = await cbOn('p9m.lvh.me', there.flow)
      expect(res.headers.get('location')).toBe('http://sbx.lvh.me/auth/oidc')
      expect(cookieValue(res, 'p9m_session')).toBeUndefined()
      // USER_CONSOLE: the console is theirs too
      vi.stubEnv('USER_CONSOLE', 'true')
      const console_ = await cbOn('p9m.lvh.me', (await startOn('p9m.lvh.me')).flow)
      expect(console_.headers.get('location')).toBe('/')
      expect(readSession(cookieValue(console_, 'p9m_session'))).toMatchObject({ sub: 'bob@example.com', role: 'user' })
      vi.stubEnv('USER_CONSOLE', '')
      // The admin signs in there
      claims = { email: 'boss@example.com', email_verified: true }
      expect(readSession(cookieValue(await cbOn('p9m.lvh.me', (await startOn('p9m.lvh.me')).flow), 'p9m_session'))).toMatchObject({ role: 'admin' })
    } finally { vi.stubEnv('USER_HOST', 'off'); vi.stubEnv('OIDC_ADMIN_EMAILS', ''); claims = { email: 'Alice@Example.com', email_verified: true } }
  })

  it("the callback address is made from USER_HOST for the user's site, whatever Host the request had", async () => {
    vi.stubEnv('USER_HOST', 'sbx.lvh.me')
    try {
      const sentTo = async (host: string) => new URL((await oidcStart(new Request('http://p9m.lvh.me/auth/oidc', { headers: { host } }))).headers.get('location')!).searchParams.get('redirect_uri')
      for (const host of ['sbx.lvh.me', 'SBX.lvh.me:8443']) expect(await sentTo(host), host).toBe('http://sbx.lvh.me/auth/callback')
      for (const host of ['p9m.lvh.me', 'evil.example', 'sbx.lvh.me.evil.example', 'evil.example/sbx.lvh.me']) expect(await sentTo(host), host).toBe('http://p9m.lvh.me/auth/callback')
      // No USER_HOST: one address
      vi.stubEnv('USER_HOST', 'off')
      expect(await sentTo('sbx.lvh.me')).toBe('http://p9m.lvh.me/auth/callback')
    } finally { vi.stubEnv('USER_HOST', 'off') }
  })

  it('after it, only to an address of this server: anything else a next cookie names is left out', async () => {
    for (const next of ['https://evil.example/', '//evil.example/auth/app/start?rd=x', '/settings', '/auth/app/start?rd=x\r\nx: y', '/\\evil.example']) {
      const res = await callback(new Request('http://p9m.lvh.me/auth/callback?code=abc&state=state-1', { headers: { cookie: `p9m_oidc=${await start()}; p9m_next=${signNext(next)}` } }))
      expect(res.headers.get('location'), next).toBe('/')
    }
  })

  it('the provider unavailable: said on the sign-in page', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await withCalls({ 'oidc.begin': () => { throw new Error('p9m-login: oidc.begin failed (500)') } }, async () => {
      expect((await oidcStart(new Request('http://p9m.lvh.me/auth/oidc'))).headers.get('location')).toBe('/login?error=Sign-in%20provider%20unavailable')
    })
    error.mockRestore()
  })

  it('an address on OIDC_ADMIN_EMAILS gets an admin session; anyone else a user one', async () => {
    vi.stubEnv('OIDC_ADMIN_EMAILS', 'alice@example.com')
    try {
      expect(readSession(cookieValue(await cb(await start()), 'p9m_session'))).toMatchObject({ sub: 'alice@example.com', role: 'admin' })
      claims = { email: 'bob@example.com', email_verified: true }
      expect(readSession(cookieValue(await cb(await start()), 'p9m_session'))).toMatchObject({ sub: 'bob@example.com', role: 'user' })
    } finally { vi.stubEnv('OIDC_ADMIN_EMAILS', '') }
  })

  it('rejects a claims email with no "@" (a lax provider could otherwise hand out sub "admin")', async () => {
    claims = { email: 'admin', email_verified: true }
    const res = await cb(await start())
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toMatch(/^\/login\?error=/)
    expect(cookieValue(res, 'p9m_session')).toBeUndefined()
  })
})
