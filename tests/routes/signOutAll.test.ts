import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import path from 'node:path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('APP_SIGNOUTS_FILE', path.join(process.env.AUDIT_DIR!, '..', 'signOutAll-test.json'))
vi.stubEnv('HUB_ALLOWED_DOMAINS', 'example.com')
const post = (await import('../../routes/users/sign-out-all/POST')).default
const { createHubSession, createSession } = await import('../../services/session')
const { createToken } = await import('../../services/tokens')
const { hubViewer } = await import('../../services/hub/session')
const { getPrincipal } = await import('../../services/principal')
const { pageSession } = await import('../../services/ui/layout')
const { decide } = await import('../../services/appAccess/decide')
const { APP_COOKIE, appCookieValue } = await import('../../services/appAccess/sign')
const { signedOutAt, _resetSignOuts } = await import('../../services/appAccess/signouts')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { ProofRefused } = await import('../../services/login/ops')
const { withLogin } = await import('../../services/login/context')
const { ADMIN } = await import('../helpers/fakeWeb')
const { testProofs } = await import('../helpers/proofs')
const { tempAuditLog } = await import('../helpers/auditLog')

const ANN = 'ann@example.com'
/** Signed in a minute ago */
const session = (sub: string, role: 'user' | 'admin', at = Date.now() - 60_000) => ({ cookie: `p9m_session=${createSession(sub, role, at)}` })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const ask = async (headers: Record<string, string>) => post(new Request('http://p9m.lvh.me/users/sign-out-all', { method: 'POST', headers: { host: 'p9m.lvh.me', origin: 'http://p9m.lvh.me', ...headers } }))
const on = (headers: Record<string, string>) => new Request('http://p9m.lvh.me/', { headers: { host: 'p9m.lvh.me', ...headers } })

let log: ReturnType<typeof tempAuditLog>
let usual: Parameters<typeof setLoginForTests>[0]
beforeEach(() => { log = tempAuditLog(); usual = { ...login(), proveNow: proverForTests()! } })
afterEach(() => { log.close(); setLoginForTests(usual); vi.stubEnv('USER_CONSOLE', '') })
const nobodyOut = () => expect(signedOutAt('nobody@example.com')).toBeNull()

// In this order: the last one signs everyone out, in this file's login service too
describe('POST /users/sign-out-all: who may not', () => {
  it('sign everyone out: a user gets 403', async () => {
    for (const mode of ['true', 'advanced']) {
      vi.stubEnv('USER_CONSOLE', mode)
      expect((await ask(session(ANN, 'user'))).status, mode).toBe(403)
    }
    expect((await ask(bearer(createToken(ANN, 'laptop', '30d').token))).status).toBe(403)
    expect((await ask({})).status).toBe(401)
    nobodyOut()
  })

  it('no token, not even the admin\'s: only a browser session', async () => {
    const res = await ask(bearer('admin-secret'))
    expect([res.status, await res.json()]).toEqual([403, { error: 'Only when signed in with a browser, not with a token' }])
    nobodyOut()
  })

  it('a form of another site, or a sandbox app\'s on a sibling address: 403', async () => {
    const admin = session('admin', 'admin')
    const elsewhere: Array<Record<string, string>> = [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'http://shop.lvh.me', 'sec-fetch-site': 'same-site' }, { origin: 'http://p9m.lvh.me', 'sec-fetch-site': 'cross-site' }]
    for (const headers of elsewhere) {
      expect((await ask({ ...admin, ...headers })).status, JSON.stringify(headers)).toBe(403)
    }
    const bare = new Request('http://p9m.lvh.me/users/sign-out-all', { method: 'POST', headers: { host: 'p9m.lvh.me', ...admin } })
    expect((await post(bare)).status).toBe(403)
    nobodyOut()
  })

  it('signed out meanwhile: 401, and nobody else is', async () => {
    setLoginForTests({ ...usual!, call: async () => { throw new ProofRefused('signed out') } })
    expect((await ask(session('admin', 'admin'))).status).toBe(401)
    nobodyOut()
  })
})

describe('POST /users/sign-out-all', () => {
  it('sign everyone out: sessions, Hub and app cookies from before are refused, an access token still works', async () => {
    const before = Date.now() - 60_000
    const ann = session(ANN, 'user'), admin = session('admin', 'admin')
    const hub = new Request('http://hub.lvh.me/', { headers: { host: 'hub.lvh.me', cookie: `p9m_hub=${createHubSession(ANN, null, before)}` } })
    const { token } = createToken(ANN, 'laptop', '30d')
    const app = async (at: number) => (await decide({ host: 'shop.lvh.me', proto: 'http', uri: '/', cookie: `${APP_COOKIE}=${appCookieValue('shop.lvh.me', { sub: ANN, role: 'user' }, at)}` },
      { access: async () => ({ sandbox: 'p9m-shop', owner: ANN, access: 'owner' }) })).status
    expect([pageSession(on(ann))?.sub, (await hubViewer(hub))?.sub, await app(before)]).toEqual([ANN, ANN, 200])

    const res = await ask(admin)
    expect(res.status).toBe(200)
    const { at } = await res.json()
    expect(at).toBeGreaterThan(before)
    expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^p9m_session=; .*Max-Age=0/)])

    expect([pageSession(on(ann)), pageSession(on(admin)), await hubViewer(hub), await app(before)]).toEqual([null, null, null, 302])
    // Kept over a restart of the web
    _resetSignOuts()
    expect(await app(before)).toBe(302)
    expect(getPrincipal(on(bearer(token)))?.sub).toBe(ANN)
    expect(getPrincipal(on(bearer('admin-secret')))?.sub).toBe('admin')
    // Signing in again works
    expect(pageSession(on(session(ANN, 'user', at + 1)))?.sub).toBe(ANN)
    expect(await app(at + 1)).toBe(200)

    expect((await log.events()).map(e => [e.action, e.outcome, e.actor])).toEqual([['session.end_all', 'ok', { sub: 'admin', role: 'admin', via: 'session' }]])
    // The admin's own copy of the cookie: over
    expect((await ask(admin)).status).toBe(401)
  })

  it('done, but not kept for the apps: an error that says so, the cookie gone all the same', async () => {
    const good = process.env.APP_SIGNOUTS_FILE!
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Under a file: no folder can be made there
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(good, 'x', 'signouts.json'))
    const t = Date.now()
    setLoginForTests({ ...usual!, call: (async () => ({ at: t })) as never })
    try {
      const res = await ask(session('admin', 'admin', t + 1000))
      expect(res.status).toBe(500)
      expect((await res.json()).error).toMatch(/^Everyone is signed out, but .*could not be saved/)
      expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^p9m_session=; .*Max-Age=0/)])
    } finally { vi.stubEnv('APP_SIGNOUTS_FILE', good); warn.mockRestore() }
  })

  it("a script beside the server (sign-out-all.mjs) may: with its own proof, and it is in the audit log", async () => {
    const proof = testProofs().prove(ADMIN), t = Date.now()
    const call = vi.fn(async () => ({ at: t }))
    setLoginForTests({ ...usual!, call: call as never })
    const res = await withLogin({ scriptProof: proof }, () => ask({}))
    expect([res.status, await res.json()]).toEqual([200, { at: t }])
    expect(call.mock.calls).toEqual([['signOutAll', { proof }]])
    expect((await log.events()).map(e => [e.action, e.outcome, e.actor.via])).toEqual([['session.end_all', 'ok', 'admin-token']])
  })

  it('the answer lost: the error goes on, asked once, and the apps\' sign-ins are over all the same', async () => {
    const call = vi.fn(async () => { throw new LoginDownError() })
    const t = Date.now()
    setLoginForTests({ ...usual!, call })
    await expect(ask(session('admin', 'admin', t + 1000))).rejects.toBeInstanceOf(LoginDownError)
    expect(call).toHaveBeenCalledOnce()
    expect(signedOutAt('nobody@example.com')).toBeGreaterThanOrEqual(t)
  })
})
