import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import os from 'node:os'; import path from 'node:path'; import fs from 'node:fs'
import { startResponse, nextAfterSignIn } from '../../../services/appAccess/start'
import { redeemTicket, signNext, _resetSign } from '../../../services/appAccess/sign'

const levels: Record<string, 'public' | 'certificate' | 'domain' | 'owner'> = { 'shop-cert.example.com': 'certificate', 'shop-pub.example.com': 'public', 'shop-dom.example.com': 'domain', 'shop-own.example.com': 'owner' }
const deps = (viewer: { sub: string; role: 'user' | 'admin'; exp?: number } | null) => ({
  session: () => viewer ? { exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600, at: Date.now(), ...viewer } : null,
  certificate: async () => ({ required: false, owner: null as string | null, sandbox: null as string | null }),
  access: async (h: string) => levels[h.replace(/:\d+$/, '')] ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: levels[h] } : null,
  env: { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv,
})
const at = (rd: string) => new Request(`https://p9m.example.com/auth/app/start?rd=${encodeURIComponent(rd)}`)

describe('/auth/app/start', () => {
  beforeEach(() => { vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-')), 'k')); _resetSign() })
  it('not signed in: to sign-in, remembering where to come back', async () => {
    const r = await startResponse(at('https://shop-dom.example.com/a'), deps(null))
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe('/login')
    expect(r.headers.get('set-cookie')).toMatch(/^p9m_next=/)
  })
  it('without the certificate this server asks for: the same page for every address, and none is looked up', async () => {
    const access = vi.fn(deps(null).access)
    for (const rd of ['https://shop-pub.example.com/', 'https://shop-own.example.com/', 'https://none.example.com/']) {
      const r = await startResponse(at(rd), { ...deps({ sub: 'bob@example.com', role: 'user' }), access, certificate: async () => ({ required: true, owner: null, sandbox: null }) })
      expect(r.status).toBe(403)
      expect(await r.text()).toContain('This server asks for a certificate')
    }
    expect(access).not.toHaveBeenCalled()
  })
  it('an app that opens with a certificate: back to it, without a ticket or a sign-in', async () => {
    const r = await startResponse(at('https://shop-cert.example.com/a'), deps(null))
    expect([r.status, r.headers.get('location')]).toEqual([302, 'https://shop-cert.example.com/a'])
  })
  it('allowed: a ticket for that host, to its landing path, absolute', async () => {
    const r = await startResponse(at('https://shop-own.example.com/a?b=1'), deps({ sub: 'bob@example.com', role: 'user' }))
    const loc = new URL(r.headers.get('location')!)
    expect(`${loc.origin}${loc.pathname}`).toBe('https://shop-own.example.com/__p9m/auth')
    expect(loc.searchParams.get('rd')).toBe('/a?b=1')
    expect(redeemTicket(loc.searchParams.get('ticket')!, 'shop-own.example.com')).toMatchObject({ sub: 'bob@example.com', role: 'user' })
  })
  it('signed in, not allowed: a page that says who may open it, no ticket', async () => {
    const r = await startResponse(at('https://shop-own.example.com/'), deps({ sub: 'ann@example.com', role: 'user' }))
    expect(r.status).toBe(403)
    const html = await r.text()
    expect(html).toContain('only to its owner')
    expect(html).toContain('ann@example.com')
    expect(html).not.toContain('ticket')
  })
  it('rd elsewhere than a sandbox app of this Purgatorium: 400', async () => {
    for (const rd of ['https://evil.example/x', 'https://p9m.example.com/', 'javascript:alert(1)', 'not a url'])
      expect((await startResponse(at(rd), deps({ sub: 'bob@example.com', role: 'user' }))).status).toBe(400)
  })
  it('after sign-in: back to the start path only from the p9m_next that start set (signed)', async () => {
    const r = await startResponse(at('https://shop-dom.example.com/a'), deps(null))
    const value = r.headers.get('set-cookie')!.split(';')[0].slice('p9m_next='.length)
    const next = (v: string) => new Request('https://p9m.example.com/', { headers: { cookie: `p9m_next=${v}` } })
    expect(nextAfterSignIn(next(value))).toBe('/auth/app/start?rd=' + encodeURIComponent('https://shop-dom.example.com/a'))
    // A sandbox app on a sibling address can set this cookie for the whole domain: an unsigned one is ignored
    expect(nextAfterSignIn(next(encodeURIComponent('/auth/app/start?rd=https%3A%2F%2Fevil-app.example.com%2F')))).toBeNull()
    expect(nextAfterSignIn(next(encodeURIComponent('/auth/app/start?rd=x\r\nSet-Cookie: a=b')))).toBeNull()
    expect(nextAfterSignIn(next('garbage'))).toBeNull()
  })
  it('after sign-in: also back to /activate (the /p9m:init approval), signed, no control characters', async () => {
    const next = (v: string) => new Request('https://p9m.example.com/', { headers: { cookie: `p9m_next=${v}` } })
    expect(nextAfterSignIn(next(signNext('/activate?code=BCDF-GHJK')))).toBe('/activate?code=BCDF-GHJK')
    expect(nextAfterSignIn(next(signNext('/activate?code=x\r\nSet-Cookie: a=b')))).toBeNull()
    expect(nextAfterSignIn(next(signNext('/activatex?code=1')))).toBeNull()
    expect(nextAfterSignIn(next(signNext('//evil.example.com/activate?')))).toBeNull()
    expect(nextAfterSignIn(next(encodeURIComponent('/activate?code=BCDF-GHJK')))).toBeNull()
  })
  it('after sign-in: also back to the Backups page', () => {
    const next = (v: string) => new Request('https://p9m.example.com/', { headers: { cookie: `p9m_next=${v}` } })
    expect(nextAfterSignIn(next(signNext('/backups')))).toBe('/backups')
    for (const other of ['/backups/x', '/backupsx', '//evil.example.com/backups']) expect(nextAfterSignIn(next(signNext(other)))).toBeNull()
  })
  it("after sign-in: also back to a sandbox's terminal (/p9m:teleport's link), and nowhere near it", async () => {
    const next = (v: string) => new Request('https://p9m.example.com/', { headers: { cookie: `p9m_next=${v}` } })
    const link = '/sandboxes/p9m-shop/terminal?container=claude&resume=0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b&dir=/home/agent/workspace/shop'
    expect(nextAfterSignIn(next(signNext(link)))).toBe(link)
    expect(nextAfterSignIn(next(signNext('/sandboxes/p9m-shop/terminal')))).toBe('/sandboxes/p9m-shop/terminal')
    expect(nextAfterSignIn(next(signNext('/sandboxes/p9m-shop/terminalx')))).toBeNull()
    expect(nextAfterSignIn(next(signNext('/sandboxes/a/b/terminal?')))).toBeNull()
    expect(nextAfterSignIn(next(signNext('//evil.example.com/sandboxes/x/terminal?')))).toBeNull()
    expect(nextAfterSignIn(next(encodeURIComponent(link)))).toBeNull()
  })
  it('a public app: straight back to it, no ticket (the app itself would receive it)', async () => {
    const r = await startResponse(at('https://shop-pub.example.com/a'), deps({ sub: 'bob@example.com', role: 'user' }))
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe('https://shop-pub.example.com/a')
  })
  it("the ticket goes over Purgatorium's own scheme (never http when it is https), without a port", async () => {
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
    for (const rd of ['http://shop-own.example.com/a', 'https://shop-own.example.com:443/a']) {
      const loc = new URL((await startResponse(at(rd), deps({ sub: 'bob@example.com', role: 'user' }))).headers.get('location')!)
      expect(`${loc.protocol}//${loc.host}${loc.pathname}`).toBe('https://shop-own.example.com/__p9m/auth')
      expect(redeemTicket(loc.searchParams.get('ticket')!, 'shop-own.example.com')).toMatchObject({ sub: 'bob@example.com', role: 'user' })
    }
  })
  it('the ticket carries the cookie lifetime: APP_COOKIE_HOURS, capped at the session end', async () => {
    const ticketOf = async (exp: number) => {
      const loc = new URL((await startResponse(at('https://shop-own.example.com/'), deps({ sub: 'bob@example.com', role: 'user', exp }))).headers.get('location')!)
      return redeemTicket(loc.searchParams.get('ticket')!, 'shop-own.example.com')!
    }
    const now = Math.floor(Date.now() / 1000)
    expect((await ticketOf(now + 7 * 24 * 3600)).cookieS).toBe(28800)
    vi.stubEnv('APP_COOKIE_HOURS', '168')
    expect((await ticketOf(now + 2 * 24 * 3600)).cookieS).toBeGreaterThan(172790)
    expect((await ticketOf(now + 2 * 24 * 3600)).cookieS).toBeLessThanOrEqual(172800)
    expect((await ticketOf(now + 30 * 24 * 3600)).cookieS).toBe(604800)
  })
})

describe('/auth/app/start: invited apps', () => {
  const ienv = { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', HUB_ENABLED: 'true' } as NodeJS.ProcessEnv
  const ideps = (viewer: { sub: string; role: 'user' | 'admin' } | null, env = ienv) => ({ ...deps(viewer), env,
    access: async (h: string) => h.startsWith('shop-inv.') ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'invited' as const, allow: ['anna@customer.com'] } : null })
  beforeEach(() => { vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-')), 'k')); _resetSign() })
  it('with the Hub: on to the Hub, whether or not signed in here, no ticket', async () => {
    for (const v of [null, { sub: 'bob@example.com', role: 'user' as const }]) {
      const r = await startResponse(at('https://shop-inv.example.com/a?b=1'), ideps(v))
      expect(r.status).toBe(302)
      expect(r.headers.get('location')).toBe('https://hub.example.com/auth/app/start?rd=' + encodeURIComponent('https://shop-inv.example.com/a?b=1'))
    }
  })
  it('without the Hub: as owner (the owner gets a ticket, anyone else the owner-only page)', async () => {
    const off = { ...ienv, HUB_ENABLED: 'false' }
    const ok = await startResponse(at('https://shop-inv.example.com/'), ideps({ sub: 'bob@example.com', role: 'user' }, off))
    expect(new URL(ok.headers.get('location')!).pathname).toBe('/__p9m/auth')
    const no = await startResponse(at('https://shop-inv.example.com/'), ideps({ sub: 'ann@example.com', role: 'user' }, off))
    expect(no.status).toBe(403)
    expect(await no.text()).toContain('only to its owner')
  })
})

describe('/auth/app/start with other public ports', () => {
  const penv = { HOST_DOMAIN: 'example.com', PUBLIC_URL: 'http://p9m.example.com:8080', HTTP_PORT: '8080', HTTPS_PORT: '8443', HUB_ENABLED: 'true' } as NodeJS.ProcessEnv
  const bob = { sub: 'bob@example.com', role: 'user' as const }
  const all: Record<string, 'public' | 'owner' | 'invited'> = { 'shop-pub.example.com': 'public', 'shop-own.example.com': 'owner', 'shop-inv.example.com': 'invited' }
  // As accessOfHost: by the name, whatever port came with it
  const pdeps = { ...deps(bob), env: penv, access: async (h: string) => { const access = all[h.replace(/:\d+$/, '')]; return access ? { sandbox: 'p9m-shop', owner: 'bob@example.com', access, allow: [] } : null } }
  const go = async (rd: string) => (await startResponse(at(rd), pdeps)).headers.get('location')!
  beforeEach(() => { vi.stubEnv('PUBLIC_URL', penv.PUBLIC_URL); vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-')), 'k')); _resetSign() })
  afterEach(() => { vi.unstubAllEnvs() })

  it('back to the app on its port, with a ticket for its name', async () => {
    const loc = new URL(await go('http://shop-own.example.com:8080/a?b=1'))
    expect(`${loc.origin}${loc.pathname}`).toBe('http://shop-own.example.com:8080/__p9m/auth')
    expect(loc.searchParams.get('rd')).toBe('/a?b=1')
    expect(redeemTicket(loc.searchParams.get('ticket')!, 'shop-own.example.com')).toMatchObject({ sub: 'bob@example.com' })
  })
  it('over https on the https port', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com:8443')
    expect(new URL(await go('https://shop-own.example.com/')).origin).toBe('https://shop-own.example.com:8443')
  })
  it('a public and an invited app too', async () => {
    expect(await go('http://shop-pub.example.com/a')).toBe('http://shop-pub.example.com:8080/a')
    expect(await go('http://shop-inv.example.com/a')).toBe('http://hub.example.com:8080/auth/app/start?rd=' + encodeURIComponent('http://shop-inv.example.com:8080/a'))
  })
  it('no port makes another host an app', async () => {
    for (const rd of ['http://evil.example:8080/', 'http://shop-own.example.com:8080@evil.example/', 'http://evil.example/?shop-own.example.com:8080'])
      expect((await startResponse(at(rd), pdeps)).status, rd).toBe(400)
  })
})
