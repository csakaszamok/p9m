import { describe, it, expect, vi } from 'vitest'

vi.mock('../../../services/wake', () => ({
  wakeByHost: vi.fn(async (host: string) =>
    host.startsWith('lim-') ? { result: 'limit', name: 'p9m-lim', refusal: { reason: 'running', title: 'Running limit reached', message: 'x', limit: 1, running: ['p9m-shop'] } }
      : host.startsWith('room-') ? { result: 'limit', name: 'p9m-room', refusal: { reason: 'room', title: 'No room above your guarantee', message: 'x', limit: 3, running: ['p9m-shop'] } }
      : host.startsWith('as-') ? { result: 'started', name: 'p9m-as', from: 'asleep' }
      : host.startsWith('ds-') ? { result: 'started', name: 'p9m-ds', from: 'deep_sleep' }
      : host.startsWith('ip-') ? { result: 'in_progress', name: 'p9m-ip' }
      : host.startsWith('old-') ? { result: 'outdated', name: 'p9m-old' }
      : host.startsWith('bk-') ? { result: 'held', name: 'p9m-bk', reason: 'backup' }
      : host.startsWith('rs-') ? { result: 'held', name: 'p9m-rs', reason: 'restore' }
      : host.startsWith('rf-') ? { result: 'held', name: 'p9m-rf', reason: 'restore', failed: true }
      : host.startsWith('lk-') || host.startsWith('own-lk') ? { result: 'locked', name: 'p9m-lk' }
      : host.startsWith('no-') ? { result: 'refused', name: 'p9m-no' }
      : host.startsWith('im-') ? { result: 'no_image', name: 'p9m-im' }
      : host.startsWith('nr-') ? { result: 'no_route', name: 'p9m-nr' }
      : { result: 'not_found' }),
  movedAppHost: vi.fn((host: string) => host.startsWith('mv-') ? host.replace(/\.p9m\.dev$/, '.p9m.app') : null),
}))

// App access: own-* is an owner-only app this visitor may not open (yet); pub-* answers 200; others are not known
vi.mock('../../../services/appAccess/decide', () => ({
  decide: vi.fn(async ({ host }: { host: string }) =>
    host.startsWith('own-') ? { status: 302, headers: { Location: 'https://p9m.lvh.me/auth/app/start?rd=x', 'Set-Cookie': '__p9m_app=v; Path=/' } }
      : host.startsWith('pub-') ? { status: 200, headers: { Cookie: '', 'X-P9m-User': '' } }
      : host.startsWith('nc-') || host.startsWith('mv-nc') ? { status: 403, headers: { 'Cache-Control': 'no-store' }, body: 'a certificate' }
      : { status: 404, headers: {} })
}))
let asked = false, strict = false
vi.mock('../../../services/consoleTls', () => ({ certificatesAsked: () => asked, strictNow: () => strict }))
vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me')
const { default: handler } = await import('../../../routes/wake/GET')
const req = (host: string) => new Request('http://localhost/wake', { headers: { host } })

describe('GET /wake', () => {
  it('without the certificate the server asks for: refused, not moved, nothing woken', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    vi.mocked(wakeByHost).mockClear()
    for (const host of ['nc-web.lvh.me', 'mv-nc-web.p9m.dev']) {
      const res = await handler(req(host))
      expect([res.status, await res.text()]).toEqual([403, 'a certificate'])
    }
    expect(wakeByHost).not.toHaveBeenCalled()
  })

  it("an app's address from before APPS_DOMAIN: 308 to the same path under the apps domain", async () => {
    const res = await handler(new Request('http://localhost/wake?q=1', { headers: { host: 'mv-web.p9m.dev', 'x-replaced-path': '/a/b', 'x-forwarded-proto': 'https' } }))
    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe('https://mv-web.p9m.app/a/b?q=1')
  })

  it('with other public ports: the moved address has the port, and the waiting page asks on it', async () => {
    vi.stubEnv('HTTP_PORT', '8080'); vi.stubEnv('HTTPS_PORT', '8443'); vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me:8080')
    try {
      const res = await handler(new Request('http://localhost/wake', { headers: { host: 'mv-web.p9m.dev', 'x-replaced-path': '/a', 'x-forwarded-proto': 'http' } }))
      expect(res.headers.get('location')).toBe('http://mv-web.p9m.app:8080/a')
      expect(await (await handler(req('ds-web.lvh.me:8080'))).text()).toMatch(/data-ready="http:\/\/[a-z0-9.]+:8080\/wake\/ready\?host=ds-web\.lvh\.me%3A8080"/)
      expect(await (await handler(req('lim-web.lvh.me:8080'))).text()).toMatch(/href="http:\/\/[a-z0-9.]+:8080\/\?wake=p9m-lim"/)
    } finally { vi.stubEnv('HTTP_PORT', undefined); vi.stubEnv('HTTPS_PORT', undefined); vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me') }
  })

  it('404s for hosts without a sandbox', async () => {
    expect((await handler(req('nope.lvh.me'))).status).toBe(404)
  })

  it("the waiting page asks Purgatorium whether the address's app answers before opening it", async () => {
    const html = await (await handler(req('ds-web.lvh.me'))).text()
    expect(html).toContain('data-ready="https://p9m.lvh.me/wake/ready?host=ds-web.lvh.me"')
    // While certificates are asked for: with the key that /wake/ready takes
    asked = true
    try {
      const { mayAskReady } = await import('../../../services/appAccess/certificate')
      const key = /data-ready="[^"]*\?host=ds-web\.lvh\.me&amp;key=([\w.-]+)"/.exec(await (await handler(req('ds-web.lvh.me'))).text())?.[1]
      expect(mayAskReady('ds-web.lvh.me', key ?? null)).toBe(true)
      expect(mayAskReady('as-web.lvh.me', key ?? null)).toBe(false)
      const asks = async () => /data-ready="[^"]+" data-ready-asks>/.test(await (await handler(req('ds-web.lvh.me'))).text())
      expect(await asks()).toBe(false)
      strict = true
      expect(await asks()).toBe(true)
    } finally { asked = strict = false }
  })

  it('serves an auto-refreshing waiting page for a deep-sleeping sandbox', async () => {
    const res = await handler(req('ds-web.lvh.me'))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('Sandbox is waking up')
    expect(html).toContain('<meta http-equiv="refresh" content="3">')
    expect(html).toContain('p9m-ds')
  })

  it('the waiting page carries the embers and the poller inline (it is served on the sandbox host, not Purgatorium’s)', async () => {
    const fs = await import('fs')
    const path = await import('path')
    const html = await (await handler(req('ds-web.lvh.me'))).text()
    expect(html).toContain('data-p9m-waiting')
    expect(html).toContain('<noscript><meta http-equiv="refresh" content="3"></noscript>')
    for (const f of ['embers.js', 'waiting.js']) {
      expect(html, f).toContain(fs.readFileSync(path.join(process.cwd(), 'ui', f), 'utf8').trim())
    }
    expect(html).not.toContain('src="/assets/')
    expect(html).toContain('data-coal')
  })

  it('one Docker refused to start: says so with the way to start it, and does not wait for ever', async () => {
    const res = await handler(req('no-web.lvh.me'))
    expect(res.status).toBe(409)
    const html = await res.text()
    expect(html).toContain('could not be started')
    expect(html).toContain('href="https://p9m.lvh.me/"')
    expect(html).not.toContain('data-p9m-waiting')
    expect(html).not.toContain('http-equiv="refresh"')
  })

  it("one whose gateway's image is not to be had: says it cannot start yet, tries again every 30 s, and does not say which image", async () => {
    const res = await handler(req('im-web.lvh.me'))
    expect(res.status).toBe(503)
    const html = await res.text()
    expect(html).toContain('<meta http-equiv="refresh" content="30">')
    expect(html).toContain('cannot start yet')
    expect(html).not.toContain('data-p9m-waiting')
    expect(html).not.toMatch(/ghcr|egress|docker/i)
  })

  it('a page that says why it does not come up: the waiting page before it opens it at once', async () => {
    const script = (await import('fs')).readFileSync('ui/waiting.js', 'utf8')
    for (const host of ['im-', 'no-', 'lim-', 'lk-']) expect(await (await handler(req(`${host}web.lvh.me`))).text(), host).toContain('data-p9m-message')
    expect(script.indexOf('[data-p9m-message]')).toBeGreaterThan(0)
    expect(script.indexOf('[data-p9m-message]')).toBeLessThan(script.indexOf('await appStarting()'))
  })

  it('a locked sandbox: says so, and does not try again by itself', async () => {
    const res = await handler(req('lk-web.lvh.me'))
    expect(res.status).toBe(423)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('This sandbox is locked')
    expect(html).toContain('p9m-lk')
    expect(html).not.toContain('http-equiv="refresh"')
    expect(html).not.toContain('<script')
  })

  it('a locked sandbox whose app is not public: sign-in first, its name not said', async () => {
    const res = await handler(req('own-lk.lvh.me'))
    expect(res.status).toBe(302)
    expect(await res.text()).not.toContain('p9m-lk')
  })

  it('escapes the sandbox name in the waiting page', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    vi.mocked(wakeByHost).mockResolvedValueOnce({ result: 'started', name: '<img src=x onerror=alert(1)>' } as never)
    const html = await (await handler(req('ds-x.lvh.me'))).text()
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
  })

  it('logs which address and client woke a deep-sleeping sandbox', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await handler(new Request('http://localhost/wake', { headers: { host: 'ds-portainer.lvh.me', 'user-agent': 'Mozilla/5.0 Test' } }))
    expect(log).toHaveBeenCalledWith('[wake] p9m-ds: a request for ds-portainer.lvh.me (Mozilla/5.0 Test) wakes it from deep sleep')
    log.mockRestore()
  })

  it('explains a sandbox created before HTTPS was enabled (409, no reload loop)', async () => {
    const res = await handler(req('old-web.lvh.me'))
    expect(res.status).toBe(409)
    const html = await res.text()
    expect(html).toContain('created before HTTPS was enabled')
    expect(html).not.toContain('http-equiv="refresh"')
  })

  it('explains a running sandbox that no route reaches at this address (502, no reload loop)', async () => {
    const res = await handler(req('nr-web.lvh.me'))
    expect(res.status).toBe(502)
    const html = await res.text()
    expect(html).toContain('does not reach the sandbox')
    expect(html).toContain('p9m-nr')
    expect(html).not.toContain('http-equiv="refresh"')
  })

  it('at the running limit: says the limit was reached, what runs, where the owner chooses; retries every 30 s', async () => {
    const res = await handler(req('lim-web.lvh.me'))
    expect(res.status).toBe(409)
    const html = await res.text()
    expect(html).toContain('<title>Running limit reached — p9m-lim</title>')
    expect(html).toContain('This sandbox is asleep and cannot wake up: its owner reached their limit of 1 running sandbox.')
    // a public page: the owner's other sandboxes (their addresses) are not named here, only in the signed-in panel
    expect(html).not.toContain('shop')
    expect(html).toContain('href="https://p9m.lvh.me/?wake=p9m-lim"')
    expect(html).toContain('<meta http-equiv="refresh" content="30">')
  })
  it("the owner's link: the users' address, and the console where they may use it (the dialog is there)", async () => {
    vi.stubEnv('USER_HOST', 'sbx.lvh.me')
    try {
      expect(await (await handler(req('lim-web.lvh.me'))).text()).toContain('href="https://sbx.lvh.me/?wake=p9m-lim"')
      vi.stubEnv('USER_CONSOLE', 'true')
      expect(await (await handler(req('lim-web.lvh.me'))).text()).toContain('href="https://p9m.lvh.me/?wake=p9m-lim"')
    } finally { vi.stubEnv('USER_HOST', 'off'); vi.stubEnv('USER_CONSOLE', '') }
  })
  it('above the guarantee with no room to spare: says so, links the owner to Purgatorium, retries every 30 s', async () => {
    const res = await handler(req('room-web.lvh.me'))
    expect(res.status).toBe(409)
    const html = await res.text()
    expect(html).toContain('<title>No room above your guarantee — p9m-room</title>')
    expect(html).toContain("This sandbox cannot wake up now: its owner has more than the 3 running sandboxes guaranteed to them, and the server has no room to spare for others' guarantees.")
    expect(html).not.toContain('shop')
    expect(html).toContain('<meta http-equiv="refresh" content="30">')
  })
  // Its reloads used to say "rebuilding after a long sleep" for a sandbox that had only been asleep
  it('a wake in progress from somewhere unknown says waking up; only deep sleep says rebuilding', async () => {
    const html = await (await handler(req('ip-web.lvh.me'))).text()
    expect(html).toContain('waking up')
    expect(html).not.toContain('rebuilding')
    expect(await (await handler(req('ds-web.lvh.me'))).text()).toContain('rebuilding after a long sleep')
  })
  // A wake from sleep takes seconds: a reload every 3 s added up to 3 s; deep sleep rebuilds, every 3 s is plenty
  it('reloads every second while waking from sleep, every 3 s from deep sleep', async () => {
    expect(await (await handler(req('as-web.lvh.me'))).text()).toContain('<meta http-equiv="refresh" content="1">')
    expect(await (await handler(req('ds-web.lvh.me'))).text()).toContain('<meta http-equiv="refresh" content="3">')
  })
  it('waking from asleep: the waiting page says waking up, and carries the marker p9m waits on', async () => {
    const html = await (await handler(req('as-web.lvh.me'))).text()
    expect(html).toContain('waking up')
    expect(html).toContain('data-p9m-waiting')
  })
})

describe('GET /wake: a held sandbox', () => {
  it.each([['bk', 'Sandbox is being backed up'], ['rs', 'Sandbox is being restored']])('%s: a waiting page that says so, reloading every 5 s', async (host, title) => {
    const res = await handler(req(`${host}-web.lvh.me`))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain(`<title>${title} — p9m-${host}</title>`)
    expect(html).toContain('<div class="hint">This page opens it as soon as that is done.</div>')
    expect(html).toContain('data-p9m-waiting data-refresh="5"')
    expect(html).toContain('<meta http-equiv="refresh" content="5">')
  })
  it('its restore failed: says so, no reload', async () => {
    const res = await handler(req('rf-web.lvh.me'))
    expect(res.status).toBe(409)
    const html = await res.text()
    expect(html).toContain('Its restore did not finish. Its owner can try again.')
    expect(html).toContain('p9m-rf')
    expect(html).not.toContain('http-equiv="refresh"')
    expect(html).not.toContain('data-p9m-waiting')
  })
})

describe('GET /wake: app access', () => {
  it('an app this visitor may not open: the decision (sign-in, or the cookie), and no wake', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    const { decide } = await import('../../../services/appAccess/decide')
    vi.mocked(wakeByHost).mockClear()
    const res = await handler(new Request('http://localhost/wake', { headers: { host: 'own-web.lvh.me', 'x-replaced-path': '/a', 'x-forwarded-proto': 'https', cookie: 'k=1' } }))
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://p9m.lvh.me/auth/app/start?rd=x')
    expect(res.headers.get('set-cookie')).toBe('__p9m_app=v; Path=/')
    expect(wakeByHost).not.toHaveBeenCalled()
    expect(decide).toHaveBeenCalledWith({ host: 'own-web.lvh.me', proto: 'https', uri: '/a', cookie: 'k=1', own: null })
  })
  it('allowed (200) or not a known app (404): wakes as before', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    vi.mocked(wakeByHost).mockClear()
    await handler(req('pub-web.lvh.me'))
    await handler(req('as-web.lvh.me'))
    expect(wakeByHost).toHaveBeenCalledTimes(2)
  })
  it('the landing of an asleep app keeps its query: the ticket reaches the decision (no redirect loop)', async () => {
    const { decide } = await import('../../../services/appAccess/decide')
    vi.mocked(decide).mockClear()
    // replacepath: X-Replaced-Path is the path alone, the query stays on the request
    await handler(new Request('http://localhost/wake?ticket=t1&rd=%2Fx', { headers: { host: 'own-web.lvh.me', 'x-replaced-path': '/__p9m/auth' } }))
    expect(vi.mocked(decide).mock.calls[0][0].uri).toBe('/__p9m/auth?ticket=t1&rd=%2Fx')
  })
})

