import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appTicket } from '../../services/appAccess/ticketRoute'
import { redeemTicket, _resetSign } from '../../services/appAccess/sign'
import type { Principal } from '../../services/principal'

const bob: Principal = { sub: 'bob@example.com', role: 'user', via: 'token', sandbox: 'p9m-shop' }
const admin: Principal = { sub: 'admin', role: 'admin', via: 'admin-token' }
const owners: Record<string, string> = { 'p9m-shop': 'bob@example.com', 'p9m-shop2': 'bob@example.com', 'p9m-other': 'ann@example.com' }
const hosts: Record<string, { sandbox: string; owner: string; access: 'public' | 'certificate' | 'domain' | 'owner' }> = {
  'shop-web.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'domain' },
  'shop-pub.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'public' },
  'shop-cert.example.com': { sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'certificate' },
  'other-web.example.com': { sandbox: 'p9m-other', owner: 'ann@example.com', access: 'owner' },
  'shop2-web.example.com': { sandbox: 'p9m-shop2', owner: 'bob@example.com', access: 'owner' },
}
const log = vi.fn()
const deps = {
  access: async (h: string) => hosts[h] ?? null,
  // As getOwnedSandbox: the admin sees every sandbox, a user only theirs
  owned: async (p: Principal, name: string) => {
    const owner = owners[name]
    if (!owner || (p.role !== 'admin' && owner !== p.sub)) throw new Error(`Sandbox not found: ${name}`)
    return { owner }
  },
  log,
}
const ticketOf = (url: string) => new URL(url).searchParams.get('ticket') ?? ''

describe('POST /sandboxes/:name/app-ticket', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tkt-')), 'k'))
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
    _resetSign()
    log.mockReset()
  })

  it("the owner's token: a landing URL on the app's host, 60 s; redeeming it gives the owner and a 1 h cookie", async () => {
    const r = await appTicket(bob, 'p9m-shop', 'shop-web.example.com', Date.now(), deps)
    expect(r.status).toBe(200)
    const body = r.body as { url: string; expires_in: number }
    expect(body.expires_in).toBe(60)
    expect(body.url).toMatch(/^https:\/\/shop-web\.example\.com\/__p9m\/auth\?ticket=[^&]+&rd=%2F$/)
    expect(redeemTicket(ticketOf(body.url), 'shop-web.example.com')).toMatchObject({ sub: 'bob@example.com', role: 'user', cookieS: 3600 })
  })

  it('a full address keeps its path in rd, and the host comes from it', async () => {
    const r = await appTicket(bob, 'p9m-shop', 'https://Shop-Web.example.com/game?x=1', Date.now(), deps)
    const url = new URL((r.body as { url: string }).url)
    expect(url.host).toBe('shop-web.example.com')
    expect(url.searchParams.get('rd')).toBe('/game?x=1')
  })

  it('with other public ports: the landing URL has the port, the ticket is for the name', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com:8443'); vi.stubEnv('HTTPS_PORT', '8443')
    try {
      const url = ((await appTicket(bob, 'p9m-shop', 'https://shop-web.example.com:8443/', Date.now(), deps)).body as { url: string }).url
      expect(new URL(url).origin).toBe('https://shop-web.example.com:8443')
      expect(redeemTicket(ticketOf(url), 'shop-web.example.com')).toMatchObject({ sub: 'bob@example.com' })
    } finally { vi.stubEnv('HTTPS_PORT', undefined) }
  })

  it("another sandbox's app: 404, no ticket", async () => {
    const r = await appTicket(bob, 'p9m-shop', 'other-web.example.com', Date.now(), deps)
    expect(r.status).toBe(404)
    expect(JSON.stringify(r.body)).not.toContain('ticket=')
    expect(log).not.toHaveBeenCalled()
  })

  it("a sandbox that is not the caller's: 404", async () => {
    expect((await appTicket(bob, 'p9m-other', 'other-web.example.com', Date.now(), deps)).status).toBe(404)
  })

  it("a token limited to one sandbox: 404 for another sandbox of the same owner, even if the ownership check let it by", async () => {
    // owned() here ignores the token's scope, as a future change to getOwnedSandbox might: the route must still refuse
    const r = await appTicket(bob, 'p9m-shop2', 'shop2-web.example.com', Date.now(), deps)
    expect(r.status).toBe(404)
    expect(log).not.toHaveBeenCalled()
  })

  it("an admin may not get a ticket for a user's app: 404", async () => {
    const r = await appTicket(admin, 'p9m-other', 'other-web.example.com', Date.now(), deps)
    expect(r.status).toBe(404)
    expect(log).not.toHaveBeenCalled()
  })

  it('a public app: 404, it needs no ticket', async () => {
    const r = await appTicket(bob, 'p9m-shop', 'shop-pub.example.com', Date.now(), deps)
    expect(r).toEqual({ status: 404, body: { error: 'a public app needs no ticket' } })
    expect((await appTicket(bob, 'p9m-shop', 'shop-cert.example.com', Date.now(), deps)).body).toEqual({ error: 'this app opens with a client certificate, not with a ticket' })
  })

  it('no app, or garbage: 400', async () => {
    for (const app of [undefined, '', 42, 'not a host', 'ftp://shop-web.example.com/']) {
      expect((await appTicket(bob, 'p9m-shop', app, Date.now(), deps)).status).toBe(400)
    }
  })

  it('logs who, how, which sandbox and host; never the ticket or the token', async () => {
    const r = await appTicket(bob, 'p9m-shop', 'shop-web.example.com', Date.now(), deps)
    expect(log).toHaveBeenCalledTimes(1)
    const line = String(log.mock.calls[0][0])
    expect(line).toBe('[app-ticket] bob@example.com via token (limited to p9m-shop): p9m-shop shop-web.example.com')
    expect(line).not.toContain(ticketOf((r.body as { url: string }).url))
    expect(line).not.toMatch(/Bearer|p9m_/)
  })
})
