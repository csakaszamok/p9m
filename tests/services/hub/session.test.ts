import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordSignOut, recordSignOutAll, _resetSignOuts } from '../../../services/appAccess/signouts'
import { hubCookieHeader, hubViewer, HUB_COOKIE } from '../../../services/hub/session'
import { createHubSession, readHubSession, signValue } from '../../../services/session'
import { setLoginForTests } from '../../../services/login/index'
import { CallRefused } from '../../../services/login/ops'
import { LoginDownError } from '../../../services/login/client'

beforeEach(() => {
  process.env.SESSION_SECRET = 'test-secret'
  process.env.HOST_DOMAIN = 'example.com'
  process.env.PUBLIC_URL = 'https://p9m.example.com'
  process.env.OIDC_ALLOWED_EMAILS = 'anna@example.com'
  process.env.HUB_ALLOWED_DOMAINS = 'example.com'
})

const req = (cookie?: string) => new Request('https://hub.example.com/', { headers: cookie ? { cookie } : {} })

describe('hub session', () => {
  it('round-trips and expires', () => {
    const v = createHubSession('peter@example.com', 'Péter', 0)
    expect(readHubSession(v, 0)).toMatchObject({ sub: 'peter@example.com', name: 'Péter' })
    expect(readHubSession(v, 8 * 24 * 3600 * 1000)).toBeNull()
    expect(readHubSession(v + 'x', 0)).toBeNull()
  })
  it('is a Secure, host-only cookie on an https Hub', () => {
    const h = hubCookieHeader(HUB_COOKIE, 'v', 60)
    expect(h).toContain('__Host-p9m_hub=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure')
    expect(h).not.toContain('Domain=')
  })
  it('hubViewer re-checks the lists', async () => {
    expect((await hubViewer(req(`__Host-p9m_hub=${createHubSession('peter@example.com', null)}`)))?.sub).toBe('peter@example.com')
    expect((await hubViewer(req(`__Host-p9m_hub=${createHubSession('admin', null)}`)))?.sub).toBe('admin')
    expect(await hubViewer(req(`__Host-p9m_hub=${createHubSession('eve@other.org', null)}`))).toBeNull()
    expect(await hubViewer(req())).toBeNull()
  })
})

describe('signing out ends the Hub sign-in on every device', () => {
  beforeEach(() => { process.env.APP_SIGNOUTS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hso-')), 's.json'); _resetSignOuts() })
  const at = (v: string) => req(`__Host-p9m_hub=${v}`)
  it('a Hub cookie from before a sign-out made on 0.25 stays refused', async () => {
    // Only the web's own list knows of it: the login service has no sign-out of theirs
    const t = Date.now()
    fs.writeFileSync(process.env.APP_SIGNOUTS_FILE!, JSON.stringify({ 'anna@example.com': t - 1000 }))
    _resetSignOuts()
    const exp = Math.floor(t / 1000) + 6 * 86400
    expect(await hubViewer(at(createHubSession('anna@example.com', null, t - 2000)))).toBeNull()
    // Of 0.21.7 and older, without its time
    expect(await hubViewer(at(signValue({ hub: true, sub: 'anna@example.com', name: null, exp })))).toBeNull()
    expect(await hubViewer(at(createHubSession('anna@example.com', 'Anna', t)))).toEqual({ sub: 'anna@example.com', name: 'Anna', iat: t, at: expect.any(Number), exp: Math.floor(t / 1000) + 7 * 86400 })
  })
  it('everyone signed out: over for whoever signed in before', async () => {
    const t = Date.now()
    const before = createHubSession('peter@example.com', null, t - 60_000)
    recordSignOutAll(t - 1000)
    expect(await hubViewer(at(before))).toBeNull()
    expect((await hubViewer(at(createHubSession('peter@example.com', null, t))))?.sub).toBe('peter@example.com')
  })
  it('a Hub sign-in from before the sign-out is over; one after it, even within the same second, holds', async () => {
    const t = Date.now()
    const before = createHubSession('peter@example.com', null, t - 60_000)
    recordSignOut('Peter@example.com', t)
    expect(await hubViewer(at(before))).toBeNull()
    expect((await hubViewer(at(createHubSession('peter@example.com', null, t + 1))))?.sub).toBe('peter@example.com')
  })
  it("someone else's sign-out changes nothing", async () => {
    const v = createHubSession('peter@example.com', null, Date.now() - 60_000)
    recordSignOut('anna@example.com')
    expect((await hubViewer(at(v)))?.sub).toBe('peter@example.com')
  })
})

describe('the Hub cookies are __Host- over https: a sandbox app (a sibling host) cannot plant one', () => {
  it('written and read as __Host-; a planted plain p9m_hub is ignored', async () => {
    expect(hubCookieHeader(HUB_COOKIE, 'v', 60)).toMatch(/^__Host-p9m_hub=v; Path=\/; .*Secure$/)
    expect(hubCookieHeader('p9m_hub_oidc', 'v', 60)).toMatch(/^__Host-p9m_hub_oidc=v;/)
    const value = createHubSession('anna@example.com', 'Anna')
    expect(await hubViewer(new Request('https://hub.example.com/', { headers: { cookie: `p9m_hub=${value}` } }))).toBeNull()
    expect((await hubViewer(new Request('https://hub.example.com/', { headers: { cookie: `__Host-p9m_hub=${value}` } })))?.sub).toBe('anna@example.com')
  })
})

describe('the login service', () => {
  it('no cookie: not asked; one too long is nobody; down: the error goes on (a 503)', async () => {
    const call = vi.fn(async () => { throw new CallRefused('cookie: too long') })
    setLoginForTests({ call })
    expect(await hubViewer(req())).toBeNull()
    expect(call).not.toHaveBeenCalled()
    expect(await hubViewer(req('__Host-p9m_hub=x'))).toBeNull()
    setLoginForTests({ call: async () => { throw new LoginDownError() } })
    await expect(hubViewer(req('__Host-p9m_hub=x'))).rejects.toBeInstanceOf(LoginDownError)
  })
})
