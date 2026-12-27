import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { handleHub } from '../../../services/hub/router'
import { createHubSession } from '../../../services/session'
import { consoleYaml } from '../../../services/consoleTls'
import { createFeedKey } from '../../../services/hub/feedKey'
import { login, proverForTests, setLoginForTests } from '../../../services/login/index'
import type { LoginApi } from '../../../services/login/ops'
import type { HubEntry } from '../../../services/hub/list'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubrouter-'))
beforeEach(() => {
  Object.assign(process.env, {
    HUB_ENABLED: 'true', HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', SESSION_SECRET: 's',
    OIDC_ALLOWED_EMAILS: 'anna@example.com', HUB_ALLOWED_DOMAINS: 'example.com',
    HUB_VOTES_FILE: path.join(dir, 'votes.json'), HUB_FEED_KEY_FILE: path.join(dir, 'key'), HUB_NAMES_FILE: path.join(dir, 'names.json'),
    TRAEFIK_DYNAMIC_DIR: dir,
  })
  // Nobody is asked for a certificate, but where a test says so
  fs.writeFileSync(path.join(dir, 'console.yml'), consoleYaml(null))
  fs.rmSync(path.join(dir, 'votes.json'), { force: true })
})

const app: HubEntry = { id: 'shop-web.example.com', url: 'https://shop-web.example.com', title: 'Shop', description: '', service: 'web', port: 80, image: null, access: 'public', owner: 'anna@example.com', owner_name: 'Anna', sandbox: 'p9m-shop', status: 'running', updated_at: '2026-10-20T10:00:00.000Z', last_ran_at: null, last_ran_estimated: false }
const deps = { entries: async () => [app] }
const as = (sub: string) => ({ cookie: `__Host-p9m_hub=${createHubSession(sub, null)}` })
const get = (p: string, headers: Record<string, string> = {}) => handleHub(new Request(`https://hub.example.com${p}`, { headers }), deps)
const send = (method: string, p: string, headers: Record<string, string>) =>
  handleHub(new Request(`https://hub.example.com${p}`, { method, headers: { origin: 'https://hub.example.com', host: 'hub.example.com', ...headers } }), deps)

describe('handleHub', () => {
  it('is 404 everywhere when the Hub is off', async () => {
    process.env.HUB_ENABLED = 'false'
    expect((await get('/', as('peter@example.com'))).status).toBe(404)
  })
  it('sends a visitor to sign in, and serves the page to a viewer', async () => {
    expect((await get('/')).headers.get('location')).toBe('/login')
    const page = await get('/', as('peter@example.com'))
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('/assets/hub.js')
  })
  it('lists apps with votes, whether you voted, and whether it is yours', async () => {
    const r = await (await get('/api/hub', as('peter@example.com'))).json()
    expect(r.apps[0]).toMatchObject({ id: 'shop-web.example.com', votes: 0, voted: false, mine: false })
    expect(r.apps[0]).not.toHaveProperty('sandbox')
    expect((await get('/api/hub')).status).toBe(401)
  })
  it('votes once, takes it back; also for your own app; not for an app that is not on the Hub, not cross-site', async () => {
    expect((await send('PUT', '/api/hub/apps/shop-web.example.com/vote', as('peter@example.com'))).status).toBe(200)
    expect((await (await get('/api/hub', as('eva@example.com'))).json()).apps[0].votes).toBe(1)
    expect((await send('DELETE', '/api/hub/apps/shop-web.example.com/vote', as('peter@example.com'))).status).toBe(200)
    // As a GitHub star: the owner may vote for their own app too
    expect((await send('PUT', '/api/hub/apps/shop-web.example.com/vote', as('anna@example.com'))).status).toBe(200)
    expect((await (await get('/api/hub', as('anna@example.com'))).json()).apps[0]).toMatchObject({ votes: 1, voted: true, mine: true })
    expect((await send('PUT', '/api/hub/apps/nope.example.com/vote', as('peter@example.com'))).status).toBe(404)
    expect((await send('PUT', '/api/hub/apps/shop-web.example.com/vote', { ...as('peter@example.com'), origin: 'https://evil.example' })).status).toBe(403)
  })
  it('while the server asks for a certificate: without one nothing but the files of its pages', async () => {
    fs.writeFileSync(path.join(dir, 'console.yml'), consoleYaml('x', true))
    // One for a sandbox's apps alone is none here
    let owner: string | null = null
    const sandbox = 'p9m-shop'
    const usual = { ...login(), proveNow: proverForTests()! }
    const call = vi.fn(async (op: string) => op === 'certificates.check' ? { required: true, ca: 'x', owner, sandbox } : null)
    setLoginForTests({ call } as unknown as LoginApi)
    try {
      for (const p of ['/', '/login', '/about', '/api/hub', `/feed.xml?key=${createFeedKey()}`]) {
        const res = await get(p, as('peter@example.com'))
        expect([p, res.status, (await res.text()).includes('asks for a certificate')]).toEqual([p, 403, true])
      }
      expect(call.mock.calls.every(([op]) => op === 'certificates.check')).toBe(true)
      expect((await get('/assets/hub.css')).status).toBe(200)
      owner = 'peter@example.com'
      expect((await get('/about')).status).toBe(200)
    } finally { setLoginForTests(usual) }
  })
  it('serves the feed with the key only', async () => {
    const key = createFeedKey()
    expect((await get(`/feed.xml?key=${key}`)).status).toBe(200)
    expect((await get(`/feed.json?key=${key}`)).headers.get('content-type')).toContain('application/feed+json')
    expect((await get('/feed.xml?key=wrong')).status).toBe(404)
    expect((await get('/feed.xml')).status).toBe(404)
  })
  it('does not expose Purgatorium on the Hub host', async () => {
    for (const p of ['/sandboxes', '/mcp', '/swagger', '/swagger.json', '/me', '/overview']) {
      expect((await get(p, as('anna@example.com'))).status).toBe(404)
    }
  })
  it('OIDC: the callback address is HUB_HOST\'s, and a refusal is said on the Hub\'s sign-in page', async () => {
    const calls: unknown[] = []
    const { login, proverForTests, setLoginForTests } = await import('../../../services/login/index')
    const usual = { ...login(), proveNow: proverForTests()! }
    setLoginForTests({ call: (async (op: string, a: unknown) => {
      calls.push([op, a])
      return op === 'info' ? { oidc: true, provider: 'Corp', adminLogin: false, idleTimeout: null } : op === 'oidc.begin' ? { url: 'https://idp.example/auth', flow: 'f' } : { ok: false, message: 'Your account is not allowed to use the Hub.' }
    }) as never })
    try {
      const started = await get('/auth/oidc', { host: 'evil.example' })
      expect([started.headers.get('location'), started.headers.get('set-cookie')]).toEqual(['https://idp.example/auth', expect.stringContaining('__Host-p9m_hub_oidc=f;')])
      const back = await get('/auth/callback?code=c&state=s', { cookie: '__Host-p9m_hub_oidc=f' })
      expect(back.headers.get('location')).toBe('/login?error=Your%20account%20is%20not%20allowed%20to%20use%20the%20Hub.')
      expect(calls).toEqual([['info', {}], ['oidc.begin', { site: 'hub' }], ['oidc.finish', { site: 'hub', query: '?code=c&state=s', flow: 'f' }]])
    } finally { setLoginForTests(usual) }
  })
  it('signing out is in the audit log also when the login service does not answer', async () => {
    const { login, proverForTests, setLoginForTests } = await import('../../../services/login/index')
    const { LoginDownError } = await import('../../../services/login/client')
    const { tempAuditLog } = await import('../../helpers/auditLog')
    process.env.APP_SIGNOUTS_FILE = path.join(dir, 'signouts.json')
    const usual = { ...login(), proveNow: proverForTests()! }
    const log = tempAuditLog()
    setLoginForTests({ ...usual, call: (async (op: string, a: never) => { if (op === 'signOut') throw new LoginDownError(); return usual.call(op as never, a) }) as never })
    try {
      await expect(send('POST', '/logout', as('leaver@example.com'))).rejects.toBeInstanceOf(LoginDownError)
      expect((await log.events()).map(e => [e.action, e.outcome, e.actor.sub])).toEqual([['logout', 'failed', 'leaver@example.com']])
    } finally { setLoginForTests(usual); log.close() }
  })
  it('signs the admin in with the password', async () => {
    process.env.ADMIN_USER = 'admin'; process.env.ADMIN_PASSWORD = 'pw'; process.env.ADMIN_LOGIN = 'on'
    const r = await handleHub(new Request('https://hub.example.com/login', { method: 'POST', headers: { origin: 'https://hub.example.com', host: 'hub.example.com', 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=admin&password=pw' }), deps)
    expect(r.status).toBe(303)
    expect(r.headers.get('set-cookie')).toContain("__Host-p9m_hub=")
  })
})

describe('handleHub: app access', () => {
  const dom: HubEntry = { ...app, id: 'shop-dom.example.com', url: 'https://shop-dom.example.com', title: 'Board', access: 'domain' }
  const d = { entries: async () => [app, dom] }
  const list = async (sub: string) => (await (await handleHub(new Request('https://hub.example.com/api/hub', { headers: as(sub) }), d)).json()).apps.map((a: { id: string }) => a.id)
  it('a domain app shows to viewers who can sign in to Purgatorium; Hub-only viewers see public apps only', async () => {
    expect(await list('anna@example.com')).toEqual(['shop-web.example.com', 'shop-dom.example.com'])
    expect(await list('peter@example.com')).toEqual(['shop-web.example.com'])
  })
  it('the admin sees domain apps too (the admin opens every app)', async () => {
    expect(await list('admin')).toEqual(['shop-web.example.com', 'shop-dom.example.com'])
  })
  it('a Hub-only viewer cannot vote for a domain app (404)', async () => {
    const r = await handleHub(new Request('https://hub.example.com/api/hub/apps/shop-dom.example.com/vote', { method: 'PUT', headers: { origin: 'https://hub.example.com', host: 'hub.example.com', ...as('peter@example.com') } }), d)
    expect(r.status).toBe(404)
  })
})

describe('handleHub: images', () => {
  const PNG = (() => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(320, 16); b.writeUInt32BE(180, 20); return b })()
  it('lists each app’s image address, serves it to signed-in users only, and starts a refresh in the background', async () => {
    process.env.HUB_IMAGES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hubimg-'))
    const { refreshImages } = await import('../../../services/hub/images')
    await refreshImages([{ ...app, image: '/shot.png' }], { get: async () => ({ status: 200, body: PNG }) })
    let refreshed: unknown[] | null = null
    const d = { entries: async () => [app], refresh: (list: unknown[]) => { refreshed = list } }
    const list = await (await handleHub(new Request('https://hub.example.com/api/hub', { headers: as('peter@example.com') }), d)).json()
    expect(list.apps[0].image).toMatch(/^\/api\/hub\/apps\/shop-web\.example\.com\/image\?v=[0-9a-f]{12}$/)
    expect(refreshed).toHaveLength(1)
    const img = await handleHub(new Request(`https://hub.example.com${list.apps[0].image}`, { headers: as('peter@example.com') }), d)
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await img.arrayBuffer())).toEqual(PNG)
    expect((await handleHub(new Request(`https://hub.example.com${list.apps[0].image}`), d)).status).toBe(401)
    expect((await handleHub(new Request('https://hub.example.com/api/hub/apps/none.example.com/image', { headers: as('peter@example.com') }), d)).status).toBe(404)
  })
  it('an app without a stored image has image: null', async () => {
    process.env.HUB_IMAGES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hubimg-'))
    const list = await (await handleHub(new Request('https://hub.example.com/api/hub', { headers: as('peter@example.com') }), { entries: async () => [app], refresh: () => {} })).json()
    expect(list.apps[0].image).toBeNull()
  })
})

describe('handleHub: About', () => {
  it('serves the license notices without sign-in, and the Hub pages link to them', async () => {
    const res = await get('/about')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Based on Purgatorium (p9m)')
    expect(await (await get('/login')).text()).toContain('href="/about"')
    expect(await (await get('/', as('anna@example.com'))).text()).toContain('href="/about"')
  })
})

describe('the Hub: signing out', () => {
  it('ends that person\'s app cookies (a sign-out is recorded)', async () => {
    process.env.APP_SIGNOUTS_FILE = path.join(dir, 'app-signouts.json')
    const { signedOutAt, _resetSignOuts } = await import('../../../services/appAccess/signouts')
    _resetSignOuts()
    const r = await send('POST', '/logout', as('peter@example.com'))
    expect(r.status).toBe(303)
    expect(signedOutAt('peter@example.com')).not.toBeNull()
  })

  it('ends that sign-in in the login service too: a copy of the cookie is refused', async () => {
    const mine = as('vera@example.com')
    expect((await get('/', mine)).status).toBe(200)
    await send('POST', '/logout', mine)
    const { _resetSignOuts } = await import('../../../services/appAccess/signouts')
    // Without the web's own date
    fs.rmSync(path.join(dir, 'app-signouts.json')); _resetSignOuts()
    expect((await get('/', mine)).headers.get('location')).toBe('/login')
  })

  it('records a logout event, like the portal\'s sign-out', async () => {
    process.env.APP_SIGNOUTS_FILE = path.join(dir, 'app-signouts.json')
    const { tempAuditLog } = await import('../../helpers/auditLog')
    const log = tempAuditLog()
    try {
      await send('POST', '/logout', { ...as('peter@example.com'), 'x-p9m-client-ip': '203.0.113.8' })
      await send('POST', '/logout', {})
      expect((await log.events()).map(e => [e.action, e.outcome, e.actor, e.ip])).toEqual([['logout', 'ok', { sub: 'peter@example.com', via: 'session' }, '203.0.113.8']])
    } finally { log.close() }
  })
})

describe('the Hub: invited apps', () => {
  const inv: HubEntry = { ...app, id: 'shop-inv.example.com', url: 'https://shop-inv.example.com', title: 'Invited', access: 'invited', allow: ['peter@example.com'], owner: 'anna@example.com' }
  const both = { entries: async () => [app, inv] }
  const getB = (p: string, headers: Record<string, string> = {}) => handleHub(new Request(`https://hub.example.com${p}`, { headers }), both)
  it('visibleTo: the owner, the admin and listed people; nobody else', async () => {
    const { visibleTo } = await import('../../../services/hub/router')
    process.env.OIDC_ADMIN_EMAILS = 'boss@example.com'
    expect(visibleTo(inv, 'anna@example.com')).toBe(true)
    expect(visibleTo(inv, 'admin')).toBe(true)
    expect(visibleTo(inv, 'boss@example.com')).toBe(true)
    expect(visibleTo(inv, 'Peter@Example.com')).toBe(true)
    expect(visibleTo(inv, 'zoe@example.com')).toBe(false)
    delete process.env.OIDC_ADMIN_EMAILS
  })
  it('/api/hub: listed for a listed viewer, without the allow list; not for anyone else', async () => {
    const mine = await (await getB('/api/hub', as('peter@example.com'))).json()
    const got = mine.apps.find((a: { id: string }) => a.id === 'shop-inv.example.com')
    expect(got).toBeTruthy()
    expect(got).not.toHaveProperty('allow')
    const other = await (await getB('/api/hub', as('zoe@example.com'))).json()
    expect(other.apps.map((a: { id: string }) => a.id)).toEqual(['shop-web.example.com'])
  })
  it('never in the feeds', async () => {
    const key = createFeedKey()
    expect(await (await getB(`/feed.xml?key=${key}`)).text()).not.toContain('shop-inv')
    expect(await (await getB(`/feed.json?key=${key}`)).text()).not.toContain('shop-inv')
  })
})
