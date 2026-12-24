import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
const { createSession } = await import('../../services/session')
const { setLoginForTests } = await import('../../services/login/index')
const get = (await import('../../routes/me/active/GET')).default
const post = (await import('../../routes/me/active/POST')).default

const req = (method: string, cookie?: string, origin = 'http://p9m.lvh.me') =>
  new Request('http://p9m.lvh.me/me/active', { method, headers: { host: 'p9m.lvh.me', origin, ...(cookie ? { cookie: `p9m_session=${cookie}` } : {}) } })

describe('/me/active', () => {
  it('GET tells how long is left, without renewing; POST renews (a new cookie) and tells the full time', async () => {
    const tenMinAgo = createSession('alice@example.com', 'user', Date.now() - 10 * 60_000)
    const g = await get(req('GET', tenMinAgo))
    expect(g.status).toBe(200)
    expect(g.headers.get('set-cookie')).toBeNull()
    const left = (await g.json()).idle_left
    expect(left).toBeGreaterThan(19 * 60); expect(left).toBeLessThanOrEqual(20 * 60)
    const p = post(req('POST', tenMinAgo))
    expect(p.status).toBe(200)
    expect(p.headers.get('set-cookie')).toMatch(/^p9m_session=/)
    expect(await p.json()).toMatchObject({ idle_timeout: 1800 })
  })

  it('no session, an ended one, or another site: refused', async () => {
    expect((await get(req('GET'))).status).toBe(401)
    const ended = createSession('alice@example.com', 'user', Date.now() - 31 * 60_000)
    expect(post(req('POST', ended)).status).toBe(401)
    expect(post(req('POST', createSession('alice@example.com', 'user'), 'https://evil.example')).status).toBe(403)
  })

  it('over https (the __Host- cookie): POST renews and tells the full time', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me')
    try {
      const r = post(new Request('https://p9m.lvh.me/me/active', { method: 'POST', headers: { host: 'p9m.lvh.me', origin: 'https://p9m.lvh.me', cookie: `__Host-p9m_session=${createSession('alice@example.com', 'user', Date.now() - 10 * 60_000)}` } }))
      expect(r.status).toBe(200)
      expect(r.headers.get('set-cookie')).toMatch(/^__Host-p9m_session=/)
      expect(await r.json()).toMatchObject({ idle_timeout: 1800, idle_left: 1800 })
    } finally { vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me') }
  })

  it('the idle time is the login service\'s own, asked for only when there is a session with one', async () => {
    const asked: string[] = []
    const as = (idleLeft: number | null, signedIn = true) => setLoginForTests({
      call: (async (op: string) => { asked.push(op); return { oidc: false, provider: '', adminLogin: false, idleTimeout: 7200 } }) as never,
      proveNow: a => signedIn ? { signedIn, proof: 'p', principal: { sub: 'admin', role: 'admin', via: 'session' }, session: { ...(a.renew ? { value: 'again' } : {}), exp: 2e9, idleLeft } } : { signedIn: false },
    })
    as(null, false)
    expect((await get(req('GET', 's'))).status).toBe(401)
    as(null)
    expect(await (await get(req('GET', 's'))).json()).toEqual({ idle_timeout: null, idle_left: null })
    expect(asked).toEqual([])
    as(300)
    expect(await (await get(req('GET', 's'))).json()).toEqual({ idle_timeout: 7200, idle_left: 300 })
    expect(asked).toEqual(['info'])
    // Renewed: what is left is all of it
    as(7200)
    expect(await post(req('POST', 's')).json()).toEqual({ idle_timeout: 7200, idle_left: 7200 })
    expect(asked).toEqual(['info'])
  })
})
