import { describe, it, expect, beforeEach, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { OWN_HEADER, isOwnRequest, ownRequest, readyKey } from '../../../services/appAccess/certificate'
import { appAddress, decide, withoutAppCookie } from '../../../services/appAccess/decide'
import { issueTicket, appCookieValue, readAppCookie, _resetSign } from '../../../services/appAccess/sign'
import { recordSignOut, _resetSignOuts } from '../../../services/appAccess/signouts'

const bob = { sub: 'bob@example.com', role: 'user' as const }
const ann = { sub: 'ann@example.com', role: 'user' as const }
const levels: Record<string, 'public' | 'certificate' | 'domain' | 'owner'> = { 'shop-pub.example.com': 'public', 'shop-cert.example.com': 'certificate', 'shop-dom.example.com': 'domain', 'shop-own.example.com': 'owner' }
const deps = { access: async (h: string) => levels[h] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: levels[h] } : null, certificate: async () => ({ required: false, owner: null as string | null, sandbox: null as string | null }), env: { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off' } as NodeJS.ProcessEnv }
const req = (host: string, uri = '/', cookie = '') => ({ host, proto: 'https', uri, cookie })

describe('/auth/app', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), 'k'))
    vi.stubEnv('HOST_DOMAIN', 'example.com')
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    _resetSign()
    _resetSignOuts()
  })
  it('the server asks for a certificate: without one every address is refused alike, before it is looked up', async () => {
    const access = vi.fn(deps.access), d = { ...deps, access, certificate: async () => ({ required: true, owner: null, sandbox: null }) }
    const cookie = `__p9m_app=${appCookieValue('shop-own.example.com', bob)}`
    const answers = [await decide(req('shop-pub.example.com'), d), await decide(req('shop-own.example.com', '/', cookie), d), await decide(req('nope.example.com'), d),
      await decide({ ...req('shop-pub.example.com'), own: ownRequest('shop-own.example.com') }, d)]
    for (const r of answers) expect(r).toEqual(answers[0])
    expect(answers[0]).toMatchObject({ status: 403, headers: { 'Cache-Control': 'no-store' }, body: expect.stringContaining('asks for a certificate') })
    expect(access).not.toHaveBeenCalled()
    await expect(decide(req('shop-pub.example.com'), { ...deps, certificate: async () => { throw new Error('down') } })).rejects.toThrow('down')
  })
  it('with one: a public app opens; another only with its viewer\'s own', async () => {
    const as = (owner: string) => ({ ...deps, certificate: async () => ({ required: true, owner, sandbox: null }) })
    const cookie = `__p9m_app=${appCookieValue('shop-own.example.com', bob)}`
    const landing = () => `/__p9m/auth?ticket=${encodeURIComponent(issueTicket('shop-own.example.com', bob))}&rd=%2F`
    expect((await decide(req('shop-pub.example.com'), as(ann.sub))).status).toBe(200)
    expect((await decide(req('nope.example.com'), as(ann.sub))).status).toBe(404)
    expect((await decide(req('shop-own.example.com', '/', cookie), as(bob.sub))).headers['X-P9m-User']).toBe(bob.sub)
    expect((await decide(req('shop-own.example.com', landing()), as(bob.sub))).headers['Set-Cookie']).toMatch(/^__p9m_app=/)
    for (const [uri, c] of [['/', cookie], [landing(), '']]) {
      const r = await decide(req('shop-own.example.com', uri, c), as(ann.sub))
      expect(r.headers.Location).toContain('https://p9m.example.com/auth/app/start?rd=')
      expect(r.headers).not.toHaveProperty('Set-Cookie')
    }
  })
  it('an app that asks for one: its sandbox\'s, its owner\'s or the admin\'s, whether the server asks everyone or not; no sign-in', async () => {
    const app = req('shop-cert.example.com', '/', `theirs=1; __p9m_app=${appCookieValue('shop-cert.example.com', bob)}`)
    for (const required of [false, true]) {
      const asks = vi.fn(async (_needed?: boolean) => shown), d = { ...deps, certificate: asks }
      let shown: { required: boolean; owner: string | null; sandbox: string | null }
      const as = (owner: string | null, sandbox: string | null) => { shown = { required, owner, sandbox }; return decide(app, d) }
      for (const [o, s] of [[null, 'p9m-shop'], [bob.sub, null], ['admin', null]]) expect(await as(o, s), `${required} ${o} ${s}`).toEqual({ status: 200, headers: { Cookie: 'theirs=1', 'X-P9m-User': '' } })
      // Being signed in as its owner is not enough, nor another user's certificate, nor one for another sandbox
      for (const [o, s] of [[null, null], [ann.sub, null], [null, 'p9m-other']]) {
        const r = await as(o, s)
        expect([r.status, r.body!.includes('asks for a certificate')], `${required} ${o} ${s}`).toEqual([403, true])
        expect(r.headers).not.toHaveProperty('X-P9m-User')
      }
      expect(asks.mock.calls.some(([needed]) => needed === true)).toBe(!required)
    }
    // Purgatorium's own look at it (is it up yet?)
    expect((await decide({ ...app, own: ownRequest('shop-cert.example.com') }, { ...deps, certificate: async () => { throw new Error('asked') } })).status).toBe(200)
    await expect(decide(app, { ...deps, certificate: async needed => { if (needed) throw new Error('down'); return { required: false, owner: null, sandbox: null } } })).rejects.toThrow('down')
  })
  it('one for a sandbox, while the server asks everyone: its public apps too, and the same refusal everywhere else', async () => {
    const at = (host: string, sandbox: string, cookie = '') => decide(req(host, '/', cookie), { ...deps, sandbox: async () => null, certificate: async () => ({ required: true, owner: null, sandbox }) })
    expect((await at('shop-pub.example.com', 'p9m-shop')).status).toBe(200)
    const none = await decide(req('shop-pub.example.com'), { ...deps, certificate: async () => ({ required: true, owner: null, sandbox: null }) })
    const own = `__p9m_app=${appCookieValue('shop-own.example.com', bob)}`
    for (const r of [await at('shop-pub.example.com', 'p9m-other'), await at('nope.example.com', 'p9m-shop'), await at('shop-own.example.com', 'p9m-shop', own), await at('shop-dom.example.com', 'p9m-shop')]) expect(r).toEqual(none)
    expect((await at('registry.example.com', 'p9m-shop')).status).toBe(403)
  })
  it("the registry: any valid certificate, or a sandbox's own Docker; the refusal is one that Docker reads", async () => {
    const at = (owner: string | null, sandbox: string | null, required = true) => decide({ ...req('registry.example.com', '/v2/'), ip: '172.18.0.9' },
      { ...deps, access: async () => { throw new Error('no app') }, sandbox: async ip => ip === '172.18.0.9' ? sandbox : null, certificate: async () => ({ required, owner, sandbox: null }) })
    const no = await at(null, null)
    expect(no.status).toBe(403)
    expect(JSON.parse(no.body!).errors[0]).toMatchObject({ code: 'DENIED', message: expect.stringContaining('client certificate') })
    for (const r of [await at(ann.sub, null), await at(null, 'p9m-shop'), await at(null, null, false)]) expect(r.status).toBe(200)
    await expect(decide(req('registry.example.com'), { ...deps, certificate: async () => { throw new Error('down') } })).rejects.toThrow('down')
  })
  it("the registry with a certificate for a program: only beside a token given for that sandbox, or before there is one", async () => {
    const token = (claims: unknown) => `Bearer h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
    const at = (authorization: string | null, program = true) => decide({ ...req('registry.example.com', '/v2/'), authorization },
      { ...deps, sandbox: async () => null, certificate: async () => ({ required: true, owner: null, sandbox: 'p9m-shop', program }) })
    for (const a of [null, token({ p9m_sandbox: 'p9m-shop' }), token({ p9m_sandbox: 'p9m-shop' }).replace('Bearer', 'bearer')]) expect((await at(a)).status, String(a)).toBe(200)
    const no = [token({ p9m_sandbox: 'p9m-blog' }), token({ sub: 'shop' }), token({ p9m_sandbox: ['p9m-shop'] }), token(null), 'Bearer x', 'Bearer h.e30.s, Bearer h.e30.s', `Basic ${btoa('p9m:x')}`, `${token({ p9m_sandbox: 'p9m-shop' })} x`]
    for (const a of no) {
      const r = await at(a)
      expect(r.status, a).toBe(403)
      expect(JSON.parse(r.body!).errors[0]).toMatchObject({ code: 'DENIED', message: expect.stringContaining('one sandbox') })
    }
    // One for a guest does not open it at all
    for (const a of [null, token({ p9m_sandbox: 'p9m-shop' })]) expect((await at(a, false)).status).toBe(403)
  })
  it("Purgatorium's own request goes without one, to its own host and for half a minute; it signs nobody in", async () => {
    const d = { ...deps, certificate: async () => ({ required: true, owner: null, sandbox: null }) }
    expect((await decide({ ...req('shop-pub.example.com'), own: ownRequest('shop-pub.example.com') }, d)).status).toBe(200)
    expect((await decide({ ...req('shop-own.example.com'), own: ownRequest('shop-own.example.com') }, d)).status).toBe(302)
    const own = ownRequest('A.example.com:8443', 1_000)
    expect(isOwnRequest('a.example.com', own, 31_000)).toBe(true)
    expect(isOwnRequest('a.example.com', own, 31_001)).toBe(false)
    expect(isOwnRequest('b.example.com', own, 1_000)).toBe(false)
    for (const bad of [null, '', 'x', readyKey('a.example.com', 1_000), own.replace(/^\d+/, '9999999999999'), `${own}.x`, own.slice(0, -1), '99999999999999.']) expect(isOwnRequest('a.example.com', bad, 1_000), String(bad)).toBe(false)
    expect(OWN_HEADER).toBe(OWN_HEADER.toLowerCase())
  })
  it('public: 200, the request cookies echoed, X-P9m-User empty', async () => {
    const r = await decide(req('shop-pub.example.com', '/', 'theirs=1; other=2'), deps)
    expect(r).toEqual({ status: 200, headers: { Cookie: 'theirs=1; other=2', 'X-P9m-User': '' } })
  })
  it('not public, no cookie: to Purgatorium, absolute, with the whole address', async () => {
    const r = await decide(req('shop-dom.example.com', '/a?b=1'), deps)
    expect(r.status).toBe(302)
    expect(r.headers.Location).toBe('https://p9m.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-dom.example.com/a?b=1'))
  })
  it('with USER_HOST, signing in for an app is on the users\' address', async () => {
    const r = await decide(req('shop-dom.example.com', '/a'), { ...deps, env: { ...deps.env, USER_HOST: 'sbx.example.com' } })
    expect(r.headers.Location).toBe('https://sbx.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-dom.example.com/a'))
  })
  it('USER_HOST empty: sbx.<HOST_DOMAIN>', async () => {
    const r = await decide(req('shop-dom.example.com', '/a'), { ...deps, env: { ...deps.env, USER_HOST: '' } })
    expect(r.headers.Location).toBe('https://sbx.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-dom.example.com/a'))
  })
  it('a ticket on its landing path: the cookie, and back to the page (absolute)', async () => {
    const t = issueTicket('shop-own.example.com', bob)
    const r = await decide(req('shop-own.example.com', `/__p9m/auth?ticket=${encodeURIComponent(t)}&rd=${encodeURIComponent('/x?y=1')}`), deps)
    expect(r.status).toBe(302)
    expect(r.headers.Location).toBe('https://shop-own.example.com/x?y=1')
    expect(r.headers['Set-Cookie']).toMatch(/^__p9m_app=.+; Path=\/; Max-Age=28800; HttpOnly; SameSite=Lax; Secure$/)
  })
  it('with other public ports every redirect has the port; the ticket and the cookie are for the name', async () => {
    const at = { ...deps, env: { ...deps.env, PUBLIC_URL: 'http://p9m.example.com:8080', HTTP_PORT: '8080', HTTPS_PORT: '8443' } }
    const from = (host: string, uri: string, cookie = '') => decide({ host, proto: 'http', uri, cookie }, at)
    const start = (app: string) => 'http://p9m.example.com:8080/auth/app/start?rd=' + encodeURIComponent(app)
    // Traefik says the host with its port or without
    for (const host of ['shop-own.example.com:8080', 'shop-own.example.com']) {
      expect((await from(host, '/a?b=1')).headers.Location).toBe(start('http://shop-own.example.com:8080/a?b=1'))
      expect((await from(host, '/__p9m/auth?ticket=junk')).headers.Location).toBe(start('http://shop-own.example.com:8080/'))
      const t = issueTicket('shop-own.example.com', bob)
      const r = await from(host, `/__p9m/auth?ticket=${encodeURIComponent(t)}&rd=${encodeURIComponent('/x?y=1')}`)
      expect(r.headers.Location).toBe('http://shop-own.example.com:8080/x?y=1')
      const value = r.headers['Set-Cookie'].split(';')[0].slice('__p9m_app='.length)
      expect(readAppCookie(value, 'shop-own.example.com')).toMatchObject(bob)
      expect((await from(host, '/', `__p9m_app=${value}`)).status).toBe(200)
    }
    expect((await decide(req('shop-own.example.com', '/'), { ...at, env: { ...at.env, PUBLIC_URL: 'https://p9m.example.com:8443' } })).headers.Location)
      .toBe('https://p9m.example.com:8443/auth/app/start?rd=' + encodeURIComponent('https://shop-own.example.com:8443/'))
  })
  it('a ticket with a 1 h lifetime sets a 1 h cookie', async () => {
    const t = issueTicket('shop-own.example.com', bob, Date.now(), 3600)
    const r = await decide(req('shop-own.example.com', `/__p9m/auth?ticket=${encodeURIComponent(t)}`), deps)
    expect(r.status).toBe(302)
    expect(r.headers['Set-Cookie']).toMatch(/; Max-Age=3600; /)
  })
  it('a 2-day ticket sets a 2-day cookie that keeps the ticket issue time', async () => {
    const issued = Date.now() - 10_000
    const t = issueTicket('shop-own.example.com', bob, issued, 172800)
    const r = await decide(req('shop-own.example.com', `/__p9m/auth?ticket=${encodeURIComponent(t)}`), deps)
    expect(r.headers['Set-Cookie']).toMatch(/; Max-Age=172800; /)
    const value = r.headers['Set-Cookie'].split(';')[0].slice('__p9m_app='.length)
    expect(readAppCookie(value, 'shop-own.example.com')).toEqual({ ...bob, issuedAt: issued })
  })
  it('a landing rd that leaves the host is ignored (to /)', async () => {
    const t = issueTicket('shop-own.example.com', bob)
    const r = await decide(req('shop-own.example.com', `/__p9m/auth?ticket=${encodeURIComponent(t)}&rd=${encodeURIComponent('//evil.example/x')}`), deps)
    expect(r.headers.Location).toBe('https://shop-own.example.com/')
  })
  it('with the cookie: 200, the user, and the cookies without __p9m_app', async () => {
    const c = appCookieValue('shop-own.example.com', bob)
    for (const cookie of [`__p9m_app=${c}; theirs=1`, `theirs=1; __p9m_app=${c}`, `a=1; __p9m_app=${c}; b=2`]) {
      const r = await decide(req('shop-own.example.com', '/', cookie), deps)
      expect(r.status).toBe(200)
      expect(r.headers['X-P9m-User']).toBe('bob@example.com')
      expect(r.headers.Cookie).not.toContain('__p9m_app')
    }
  })
  it('a cookie of another user for an owner app: to Purgatorium, which shows the refusal (and issues no ticket: no loop)', async () => {
    const c = appCookieValue('shop-own.example.com', ann)
    const r = await decide(req('shop-own.example.com', '/', `__p9m_app=${c}`), deps)
    expect(r.status).toBe(302)
    expect(r.headers.Location).toContain('/auth/app/start?rd=')
  })
  it('a host that is no sandbox app: 404', async () => {
    expect((await decide(req('nope.example.com'), deps)).status).toBe(404)
  })
  // A sibling app can set a junk __p9m_app for the whole domain, sent before the real one: not a lockout
  it('a junk __p9m_app before the real one does not shadow it', async () => {
    const c = appCookieValue('shop-own.example.com', bob)
    const r = await decide(req('shop-own.example.com', '/', `__p9m_app=junk; __p9m_app=${c}; theirs=1`), deps)
    expect(r.status).toBe(200)
    expect(r.headers['X-P9m-User']).toBe('bob@example.com')
  })
  it('withoutAppCookie', () => {
    expect(withoutAppCookie('__p9m_app=x')).toBe('')
    expect(withoutAppCookie('a=1;__p9m_app=x;  b=2')).toBe('a=1; b=2')
  })

  describe('after a sign-out', () => {
    const own = 'shop-own.example.com'
    it('a cookie issued before it: as no cookie (to sign-in)', async () => {
      const t = Date.now() - 60_000
      const c = appCookieValue(own, bob, t)
      recordSignOut('Bob@example.com', t + 1)
      expect((await decide(req(own, '/', `__p9m_app=${c}`), deps)).status).toBe(302)
    })
    it('a cookie issued after it: opens', async () => {
      recordSignOut('bob@example.com', Date.now() - 60_000)
      const c = appCookieValue(own, bob)
      expect((await decide(req(own, '/', `__p9m_app=${c}`), deps)).status).toBe(200)
    })
    it("another user's sign-out does not matter", async () => {
      const c = appCookieValue(own, bob, Date.now() - 60_000)
      recordSignOut('ann@example.com')
      expect((await decide(req(own, '/', `__p9m_app=${c}`), deps)).status).toBe(200)
    })
    it('a cookie from before 0.21.5 (no issue time) counts as issued 8 h before its end', async () => {
      const crypto = await import('node:crypto')
      vi.stubEnv('APP_ACCESS_SECRET', 'legacy')
      const e = Date.now() + 3600_000
      const data = Buffer.from(JSON.stringify({ k: 'c', h: own, s: bob.sub, r: bob.role, e })).toString('base64url')
      const c = `${data}.${crypto.createHmac('sha256', 'legacy').update(data).digest('base64url')}`
      expect((await decide(req(own, '/', `__p9m_app=${c}`), deps)).status).toBe(200)
      recordSignOut('bob@example.com', e - 8 * 3600_000 + 1)
      expect((await decide(req(own, '/', `__p9m_app=${c}`), deps)).status).toBe(302)
    })
    it('a ticket issued before it, redeemed after: refused, no cookie', async () => {
      const ticket = issueTicket(own, bob, Date.now() - 5000)
      recordSignOut('bob@example.com')
      const r = await decide(req(own, `/__p9m/auth?ticket=${encodeURIComponent(ticket)}`), deps)
      expect(r.status).toBe(302)
      expect(r.headers['Set-Cookie']).toBeUndefined()
      expect(r.headers.Location).toContain('/auth/app/start?rd=')
    })
  })
})

describe('/auth/app: invited apps', () => {
  const anna = { sub: 'anna@customer.com', role: 'user' as const }
  const ienv = { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off', HUB_ENABLED: 'true', OIDC_ALLOWED_EMAILS: 'bob@example.com', HUB_ALLOWED_DOMAINS: 'customer.com' } as NodeJS.ProcessEnv
  const lists: Record<string, string[]> = { 'shop-a.example.com': ['anna@customer.com'], 'shop-b.example.com': ['dora@customer.com'] }
  const ideps = (env = ienv) => ({ access: async (h: string) => lists[h] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'invited' as const, allow: lists[h] } : null, env })
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), 'k'))
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    _resetSign()
    _resetSignOuts()
  })
  it('no cookie: to the Hub to sign in, with the whole address', async () => {
    const r = await decide(req('shop-a.example.com', '/x?y=1'), ideps())
    expect(r.status).toBe(302)
    expect(r.headers.Location).toBe('https://hub.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-a.example.com/x?y=1'))
  })
  it('a listed person with the app cookie: 200 as themself', async () => {
    const r = await decide(req('shop-a.example.com', '/', `__p9m_app=${appCookieValue('shop-a.example.com', anna)}`), ideps())
    expect(r).toEqual({ status: 200, headers: { Cookie: '', 'X-P9m-User': 'anna@customer.com' } })
  })
  it("their cookie for app A does not open app B, whose list lacks them", async () => {
    const r = await decide(req('shop-b.example.com', '/', `__p9m_app=${appCookieValue('shop-a.example.com', anna)}`), ideps())
    expect(r.status).toBe(302)
  })
  it('taken off the Hub lists: out at the next request', async () => {
    const r = await decide(req('shop-a.example.com', '/', `__p9m_app=${appCookieValue('shop-a.example.com', anna)}`), ideps({ ...ienv, HUB_ALLOWED_DOMAINS: '' }))
    expect(r.status).toBe(302)
  })
  it('a ticket for a listed person sets the cookie', async () => {
    const r = await decide(req('shop-a.example.com', `/__p9m/auth?ticket=${encodeURIComponent(issueTicket('shop-a.example.com', anna))}&rd=%2Fx`), ideps())
    expect(r.status).toBe(302)
    expect(r.headers.Location).toBe('https://shop-a.example.com/x')
    expect(r.headers['Set-Cookie']).toMatch(/__p9m_app=/)
  })
  it('without the Hub: the hop goes to Purgatorium (as owner)', async () => {
    const r = await decide(req('shop-a.example.com', '/'), ideps({ ...ienv, HUB_ENABLED: 'false' }))
    expect(r.headers.Location).toBe('https://p9m.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-a.example.com/'))
  })
})

describe('/auth/app: an admin cookie of someone no longer an admin', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), 'k'))
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    _resetSign()
    _resetSignOuts()
  })
  it('taken off OIDC_ADMIN_EMAILS: their cookie no longer opens an owner app at the next request', async () => {
    const boss = { sub: 'boss@example.com', role: 'admin' as const }
    const env = { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off', OIDC_ALLOWED_EMAILS: 'bob@example.com,boss@example.com' } as NodeJS.ProcessEnv
    const cookie = `__p9m_app=${appCookieValue('shop-own.example.com', boss)}`
    expect((await decide(req('shop-own.example.com', '/', cookie), { ...deps, env: { ...env, OIDC_ADMIN_EMAILS: 'boss@example.com' } })).status).toBe(200)
    expect((await decide(req('shop-own.example.com', '/', cookie), { ...deps, env })).status).toBe(302)
  })
})

describe('/auth/app: a granted short host', () => {
  const short: Record<string, 'owner'> = { 'aaa.example.com': 'owner', 'shop-aaa.example.com': 'owner' }
  const sdeps = { access: async (h: string) => short[h] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: short[h] } : null, certificate: deps.certificate, env: { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off' } as NodeJS.ProcessEnv }
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), 'k'))
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    _resetSign()
    _resetSignOuts()
  })
  it('the sign-in hop and the ticket stay on the short host', async () => {
    const r = await decide(req('aaa.example.com', '/x'), sdeps)
    expect(r.headers.Location).toBe('https://p9m.example.com/auth/app/start?rd=' + encodeURIComponent('https://aaa.example.com/x'))
    const t = await decide(req('aaa.example.com', `/__p9m/auth?ticket=${encodeURIComponent(issueTicket('aaa.example.com', bob))}&rd=%2Fx`), sdeps)
    expect(t.headers.Location).toBe('https://aaa.example.com/x')
    expect(t.headers['Set-Cookie']).toMatch(/__p9m_app=/)
  })
  it("the long host's cookie does not open the short one", async () => {
    expect((await decide(req('aaa.example.com', '/', `__p9m_app=${appCookieValue('shop-aaa.example.com', bob)}`), sdeps)).status).toBe(302)
  })
})

describe('appAddress', () => {
  it("the address goes out with p9m's own port", () => {
    const at = (url: string, env: NodeJS.ProcessEnv = {}) => appAddress(new URL(url), env)
    const other = { HTTP_PORT: '8080', HTTPS_PORT: '8443' }
    for (const port of ['', ':8080', ':9000']) {
      expect(at(`http://shop-web.example.com${port}/a?b=1#c`)).toBe('http://shop-web.example.com/a?b=1#c')
      expect(at(`https://shop-web.example.com${port}/a?b=1#c`)).toBe('https://shop-web.example.com/a?b=1#c')
      expect(at(`http://shop-web.example.com${port}/a`, other)).toBe('http://shop-web.example.com:8080/a')
      expect(at(`https://shop-web.example.com${port}/a`, other)).toBe('https://shop-web.example.com:8443/a')
      // Only one of the two is another one
      expect(at(`https://shop-web.example.com${port}/a`, { HTTP_PORT: '8080' })).toBe('https://shop-web.example.com/a')
    }
  })
})
