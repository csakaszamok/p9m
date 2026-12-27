import { describe, it, expect, beforeEach, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { hubStartResponse, hubNextAfterSignIn, hubRole, HUB_NEXT_COOKIE } from '../../../services/hub/appStart'
import { redeemTicket, signNext, _resetSign } from '../../../services/appAccess/sign'
import type { HostAccess } from '../../../services/appAccess/hosts'

const env = {
  HOST_DOMAIN: 'example.com', PUBLIC_URL: 'https://p9m.example.com', USER_HOST: 'off', HUB_ENABLED: 'true',
  OIDC_ALLOWED_EMAILS: 'bob@example.com,carl@example.com', OIDC_ADMIN_EMAILS: 'boss@example.com', HUB_ALLOWED_DOMAINS: 'customer.com',
} as NodeJS.ProcessEnv
const apps: Record<string, HostAccess> = {
  'shop-inv.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'invited', allow: ['anna@customer.com'] },
  'shop-dom.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'domain' },
  'shop-own.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'owner' },
  'shop-pub.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'public' },
}
const deps = (sub: string | null, e = env) => ({
  session: () => sub ? { sub, name: null, exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600, iat: Date.now(), at: Date.now() } : null,
  access: async (h: string) => apps[h.replace(/:\d+$/, '')] ?? null,
  env: e,
})
const at = (rd: string) => new Request(`https://hub.example.com/auth/app/start?rd=${encodeURIComponent(rd)}`)

describe('the Hub signs people in for invited apps', () => {
  beforeEach(() => { vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-')), 'k')); _resetSign() })

  it('not an app address of this Purgatorium: 400', async () => {
    for (const rd of ['https://evil.example/x', 'javascript:alert(1)', 'not a url', 'https://p9m.example.com/'])
      expect((await hubStartResponse(at(rd), deps('anna@customer.com'))).status, rd).toBe(400)
  })
  it('not invited: never a ticket from the Hub (domain and owner on to Purgatorium, public straight through)', async () => {
    for (const host of ['shop-dom.example.com', 'shop-own.example.com']) {
      const r = await hubStartResponse(at(`https://${host}/a`), deps('bob@example.com'))
      expect(r.status).toBe(302)
      expect(r.headers.get('location')).toBe('https://p9m.example.com/auth/app/start?rd=' + encodeURIComponent(`https://${host}/a`))
    }
    expect((await hubStartResponse(at('https://shop-pub.example.com/a'), deps('bob@example.com'))).headers.get('location')).toBe('https://shop-pub.example.com/a')
  })
  it('the Hub off: on to Purgatorium', async () => {
    const r = await hubStartResponse(at('https://shop-inv.example.com/'), deps('anna@customer.com', { ...env, HUB_ENABLED: 'false' }))
    expect(r.headers.get('location')).toMatch(/^https:\/\/p9m\.example\.com\/auth\/app\/start\?rd=/)
  })
  it('not signed in to the Hub: to its sign-in, remembering where to come back', async () => {
    const r = await hubStartResponse(at('https://shop-inv.example.com/a?b=1'), deps(null))
    expect(r.status).toBe(303)
    expect(r.headers.get('location')).toBe('/login')
    expect(r.headers.get('set-cookie')).toMatch(new RegExp(`${HUB_NEXT_COOKIE}=`))
  })
  it('signed in, not listed: a page that says so, no ticket', async () => {
    const r = await hubStartResponse(at('https://shop-inv.example.com/'), deps('dora@customer.com'))
    expect(r.status).toBe(403)
    const html = await r.text()
    expect(html).toContain('dora@customer.com')
    expect(html).toContain('action="/logout"')
    expect(html).not.toContain('ticket')
  })
  it('listed: a ticket for that host, to its landing path, as a user', async () => {
    const r = await hubStartResponse(at('https://shop-inv.example.com/a?b=1'), deps('anna@customer.com'))
    expect(r.status).toBe(302)
    const loc = new URL(r.headers.get('location')!)
    expect(`${loc.origin}${loc.pathname}`).toBe('https://shop-inv.example.com/__p9m/auth')
    expect(loc.searchParams.get('rd')).toBe('/a?b=1')
    expect(redeemTicket(loc.searchParams.get('ticket')!, 'shop-inv.example.com')).toMatchObject({ sub: 'anna@customer.com', role: 'user' })
  })
  it('the owner gets in too', async () => {
    const r = await hubStartResponse(at('https://shop-inv.example.com/'), deps('bob@example.com'))
    expect(new URL(r.headers.get('location')!).pathname).toBe('/__p9m/auth')
  })
  it('hubRole: the password admin and the OIDC admins are the admin', () => {
    expect(hubRole('admin', env)).toBe('admin')
    expect(hubRole('Boss@Example.com', env)).toBe('admin')
    expect(hubRole('anna@customer.com', env)).toBe('user')
  })
  it('after sign-in: back only to the Hub\'s own start, from its signed cookie', () => {
    const req = (v: string) => new Request('https://hub.example.com/', { headers: { cookie: `__Host-${HUB_NEXT_COOKIE}=${v}; ${HUB_NEXT_COOKIE}=${v}` } })
    expect(hubNextAfterSignIn(req(signNext('/auth/app/start?rd=x')))).toBe('/auth/app/start?rd=x')
    for (const p of ['/', '//evil.com', '/auth/app/start-x', '/auth/app/start?\r\nx']) expect(hubNextAfterSignIn(req(signNext(p))), p).toBeNull()
    expect(hubNextAfterSignIn(req('forged'))).toBeNull()
  })
  it('with other public ports every way on has the port', async () => {
    const ports = { ...env, PUBLIC_URL: 'http://p9m.example.com:8080', HTTP_PORT: '8080', HTTPS_PORT: '8443' }
    const go = async (rd: string) => (await hubStartResponse(at(rd), deps('anna@customer.com', ports))).headers.get('location')!
    const loc = new URL(await go('http://shop-inv.example.com/a?b=1'))
    expect(`${loc.origin}${loc.pathname}`).toBe('http://shop-inv.example.com:8080/__p9m/auth')
    expect(redeemTicket(loc.searchParams.get('ticket')!, 'shop-inv.example.com')).toMatchObject({ sub: 'anna@customer.com' })
    expect(await go('http://shop-pub.example.com/a')).toBe('http://shop-pub.example.com:8080/a')
    expect(await go('http://shop-dom.example.com/a')).toBe('http://p9m.example.com:8080/auth/app/start?rd=' + encodeURIComponent('http://shop-dom.example.com:8080/a'))
    expect((await hubStartResponse(at('http://evil.example:8080/'), deps('anna@customer.com', ports))).status).toBe(400)
  })
})
