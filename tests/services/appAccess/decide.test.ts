import { describe, it, expect, beforeEach, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { decide, withoutAppCookie } from '../../../services/appAccess/decide'
import { issueTicket, appCookieValue, readAppCookie, _resetSign } from '../../../services/appAccess/sign'
import { recordSignOut, _resetSignOuts } from '../../../services/appAccess/signouts'

const bob = { sub: 'bob@example.com', role: 'user' as const }
const ann = { sub: 'ann@example.com', role: 'user' as const }
const levels: Record<string, 'public' | 'domain' | 'owner'> = { 'shop-pub.example.com': 'public', 'shop-dom.example.com': 'domain', 'shop-own.example.com': 'owner' }
const deps = { access: async (h: string) => levels[h] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: levels[h] } : null, env: { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off' } as NodeJS.ProcessEnv }
const req = (host: string, uri = '/', cookie = '') => ({ host, proto: 'https', uri, cookie })

describe('/auth/app', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acc-')), 'k'))
    vi.stubEnv('HOST_DOMAIN', 'example.com')
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json'))
    _resetSign()
    _resetSignOuts()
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

  describe('p9m.public_paths', () => {
    const pdeps = { ...deps, access: async (h: string) => levels[h] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: levels[h], publicPaths: ['/sw.js', '/icon-*.png'] } : null }
    const at = (uri: string, extra: Record<string, unknown> = {}, cookie = '') => ({ ...req('shop-dom.example.com', uri, cookie), method: 'GET', rawUri: true, ...extra })
    it('a public path of a protected app: 200, nobody, the app cookie taken off, the rest kept', async () => {
      const c = appCookieValue('shop-dom.example.com', bob)
      const r = await decide(at('/sw.js', {}, `theirs=1; __p9m_app=${c}`), pdeps)
      expect(r).toEqual({ status: 200, headers: { Cookie: 'theirs=1', 'X-P9m-User': '' } })
      expect((await decide(at('/icon-192.png', { method: 'HEAD' }), pdeps)).status).toBe(200)
    })
    it('not where the URI is not vouched raw, not for other methods, not with a query: the protected way', async () => {
      expect((await decide(at('/sw.js', { rawUri: undefined }), pdeps)).status).toBe(302)
      expect((await decide(at('/sw.js', { method: 'POST' }), pdeps)).status).toBe(302)
      expect((await decide(at('/sw.js', { method: undefined }), pdeps)).status).toBe(302)
      expect((await decide(at('/sw.js?x'), pdeps)).status).toBe(302)
      expect((await decide(at('/%73w.js'), pdeps)).status).toBe(302)
      expect((await decide(at('/x/../sw.js'), pdeps)).status).toBe(302)
    })
    it('an app without public paths: as before', async () => {
      expect((await decide(at('/sw.js'), deps)).status).toBe(302)
    })
  })
})
