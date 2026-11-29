import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { issueTicket, redeemTicket, appCookieValue, readAppCookie, appCookieHeader, appCookieSeconds, _resetSign, APP_COOKIE } from '../../../services/appAccess/sign'

const ann = { sub: 'ann@example.com', role: 'user' as const }
const T = Date.parse('2026-10-20T10:00:00Z')

describe('tickets and the app cookie', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-'))
    vi.stubEnv('APP_ACCESS_SECRET', '')
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(dir, 'app-access.key'))
    _resetSign()
  })
  it('a ticket works once, for its host, within 60 s', () => {
    const t = issueTicket('shop-web.example.com', ann, T)
    expect(redeemTicket(t, 'other-web.example.com', T)).toBeNull()
    expect(redeemTicket(t, 'shop-web.example.com', T + 61_000)).toBeNull()
    const t2 = issueTicket('shop-web.example.com', ann, T)
    expect(redeemTicket(t2, 'shop-web.example.com', T + 1000)).toMatchObject(ann)
    expect(redeemTicket(t2, 'shop-web.example.com', T + 2000)).toBeNull()
  })
  it('a ticket may carry a shorter cookie lifetime', () => {
    const h = 'shop-web.example.com'
    expect(redeemTicket(issueTicket(h, ann, T, 3600), h, T)).toMatchObject({ ...ann, cookieS: 3600 })
    expect(appCookieHeader('v', true, 3600)).toContain('Max-Age=3600')
    expect(readAppCookie(appCookieValue(h, ann, T, 3600), h, T + 3_599_000)).toMatchObject(ann)
    expect(readAppCookie(appCookieValue(h, ann, T, 3600), h, T + 3_601_000)).toBeNull()
  })
  it('the cookie is for its host only and lasts 8 h', () => {
    const c = appCookieValue('shop-web.example.com', ann, T)
    expect(readAppCookie(c, 'shop-web.example.com', T + 3600_000)).toMatchObject(ann)
    expect(readAppCookie(c, 'shop-api.example.com', T)).toBeNull()
    expect(readAppCookie(c, 'shop-web.example.com', T + 8 * 3600_000 + 1000)).toBeNull()
    expect(readAppCookie(c + 'x', 'shop-web.example.com', T)).toBeNull()
  })
  it('a ticket is not a cookie and a cookie is not a ticket', () => {
    const t = issueTicket('h.example.com', ann, T)
    expect(readAppCookie(t, 'h.example.com', T)).toBeNull()
    expect(redeemTicket(appCookieValue('h.example.com', ann, T), 'h.example.com', T)).toBeNull()
  })
  it('the generated key is kept in its file and used again after a restart', () => {
    const c = appCookieValue('h.example.com', ann, T)
    expect(fs.existsSync(path.join(dir, 'app-access.key'))).toBe(true)
    _resetSign()
    expect(readAppCookie(c, 'h.example.com', T)).toMatchObject(ann)
  })
  it('the cookie header: host-only, HttpOnly, Lax, Secure on https, 8 h', () => {
    expect(appCookieHeader('v', true)).toBe(`${APP_COOKIE}=v; Path=/; Max-Age=28800; HttpOnly; SameSite=Lax; Secure`)
    expect(appCookieHeader('v', false)).not.toContain('Secure')
    expect(appCookieHeader('v', true)).not.toMatch(/Domain=/i)
  })
})

describe('the app cookie lifetime (APP_COOKIE_HOURS) and issue time', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'life-')), 'k'))
    _resetSign()
  })
  const far = Math.floor(T / 1000) + 30 * 24 * 3600
  it('8 h unless set; 1…168 whole hours; anything else 8 h', () => {
    expect(appCookieSeconds(far, T, {})).toBe(28800)
    expect(appCookieSeconds(far, T, { APP_COOKIE_HOURS: '168' })).toBe(604800)
    expect(appCookieSeconds(far, T, { APP_COOKIE_HOURS: '1' })).toBe(3600)
    for (const v of ['200', '169', '0', '7d', '1.5', '', ' ', '-3']) expect(appCookieSeconds(far, T, { APP_COOKIE_HOURS: v })).toBe(28800)
  })
  it('never longer than the session it came from', () => {
    expect(appCookieSeconds(Math.floor(T / 1000) + 3600, T, { APP_COOKIE_HOURS: '168' })).toBe(3600)
    expect(appCookieSeconds(Math.floor(T / 1000) - 5, T, { APP_COOKIE_HOURS: '168' })).toBe(1)
  })
  it('a bad value warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    appCookieSeconds(far, T, { APP_COOKIE_HOURS: '7d' }); appCookieSeconds(far, T, { APP_COOKIE_HOURS: '7d' })
    expect(warn.mock.calls.filter(c => String(c[0]).includes('APP_COOKIE_HOURS')).length).toBe(1)
    warn.mockRestore()
  })
  it('a redeemed ticket knows when it was issued; the cookie keeps it', () => {
    const h = 'shop-web.example.com'
    const v = redeemTicket(issueTicket(h, ann, T, 7200), h, T + 5000)!
    expect(v).toEqual({ ...ann, cookieS: 7200, issuedAt: T })
    expect(readAppCookie(appCookieValue(h, ann, T + 5000, 7200, v.issuedAt), h, T + 6000)).toEqual({ ...ann, issuedAt: T })
    expect(readAppCookie(appCookieValue(h, ann, T + 5000), h, T + 6000)).toEqual({ ...ann, issuedAt: T + 5000 })
  })
  it('a cookie from before the issue time existed counts as issued 8 h before its end', () => {
    const h = 'shop-web.example.com'
    const e = T + 3600_000
    const data = Buffer.from(JSON.stringify({ k: 'c', h, s: ann.sub, r: ann.role, e })).toString('base64url')
    const crypto = require('node:crypto') as typeof import('node:crypto')
    vi.stubEnv('APP_ACCESS_SECRET', 'legacy-test-secret')
    const key = 'legacy-test-secret'
    const mac = crypto.createHmac('sha256', key).update(data).digest('base64url')
    expect(readAppCookie(`${data}.${mac}`, h, T)).toEqual({ ...ann, issuedAt: e - 8 * 3600_000 })
  })
})
