import { describe, it, expect } from 'vitest'
import { accessDefault, accessOfLabel, mostRestrictive, mayOpen } from '../../../services/appAccess/level'

const env = (o: Record<string, string> = {}) => ({ ...o }) as NodeJS.ProcessEnv

describe('access levels', () => {
  it('the default is owner, or APPS_ACCESS_DEFAULT when valid', () => {
    expect(accessDefault(env())).toBe('owner')
    expect(accessDefault(env({ APPS_ACCESS_DEFAULT: 'public' }))).toBe('public')
    expect(accessDefault(env({ APPS_ACCESS_DEFAULT: 'domain' }))).toBe('domain')
    expect(accessDefault(env({ APPS_ACCESS_DEFAULT: 'Owner' }))).toBe('owner')
    // An unknown default is the closed one, not public
    expect(accessDefault(env({ APPS_ACCESS_DEFAULT: 'team' }))).toBe('owner')
  })
  it('a label: its level; none: the default; anything else: owner, marked invalid', () => {
    expect(accessOfLabel('public', env())).toEqual({ access: 'public', invalid: false })
    expect(accessOfLabel(' Domain ', env())).toEqual({ access: 'domain', invalid: false })
    expect(accessOfLabel('certificate', env())).toEqual({ access: 'certificate', invalid: false })
    expect(accessOfLabel(undefined, env({ APPS_ACCESS_DEFAULT: 'domain' }))).toEqual({ access: 'domain', invalid: false })
    expect(accessOfLabel('', env())).toEqual({ access: 'owner', invalid: false })
    expect(accessOfLabel('privat', env())).toEqual({ access: 'owner', invalid: true })
  })
  it('the most restrictive of several; none: the default', () => {
    expect(mostRestrictive(['public', 'domain'], env())).toBe('domain')
    expect(mostRestrictive(['certificate', 'public'], env())).toBe('certificate')
    expect(mostRestrictive(['domain', 'owner', 'public'], env())).toBe('owner')
    expect(mostRestrictive([], env({ APPS_ACCESS_DEFAULT: 'domain' }))).toBe('domain')
  })
  it('who may open', () => {
    const u = { sub: 'ann@example.com', role: 'user' as const }
    const admin = { sub: 'admin', role: 'admin' as const }
    expect(mayOpen('public', null, 'bob@example.com', env())).toBe(true)
    // By its certificate alone (decide.ts)
    expect(mayOpen('certificate', admin, 'bob@example.com', env())).toBe(false)
    expect(mayOpen('domain', null, 'bob@example.com', env())).toBe(false)
    expect(mayOpen('domain', u, 'bob@example.com', env())).toBe(true)
    expect(mayOpen('domain', u, 'bob@example.com', env({ OIDC_ALLOWED_DOMAINS: 'other.org' }))).toBe(false)
    expect(mayOpen('owner', u, 'bob@example.com', env())).toBe(false)
    expect(mayOpen('owner', { sub: 'Bob@Example.com', role: 'user' }, 'bob@example.com', env())).toBe(true)
    expect(mayOpen('owner', admin, 'bob@example.com', env())).toBe(true)
  })
})

describe('invited', () => {
  const ienv = env({ HUB_ENABLED: 'true', OIDC_ALLOWED_EMAILS: 'bob@example.com,carl@example.com', HUB_ALLOWED_DOMAINS: 'customer.com' })
  it('invited: the owner, the admin, and listed people the Hub allows', () => {
    const allow = ['anna@customer.com', 'carl@example.com']
    expect(mayOpen('invited', { sub: 'bob@example.com', role: 'user' }, 'bob@example.com', ienv, allow)).toBe(true)
    expect(mayOpen('invited', { sub: 'admin', role: 'admin' }, 'bob@example.com', ienv, allow)).toBe(true)
    expect(mayOpen('invited', { sub: 'anna@customer.com', role: 'user' }, 'bob@example.com', ienv, allow)).toBe(true)
    expect(mayOpen('invited', { sub: 'carl@example.com', role: 'user' }, 'bob@example.com', ienv, allow)).toBe(true)
  })
  it('invited: not listed, or listed but off the Hub lists: no', () => {
    expect(mayOpen('invited', { sub: 'dora@customer.com', role: 'user' }, 'bob@example.com', ienv, ['anna@customer.com'])).toBe(false)
    expect(mayOpen('invited', { sub: 'carl@example.com', role: 'user' }, 'bob@example.com', ienv, [])).toBe(false)
    expect(mayOpen('invited', { sub: 'eve@other.com', role: 'user' }, 'bob@example.com', ienv, ['eve@other.com'])).toBe(false)
    expect(mayOpen('invited', null, 'bob@example.com', ienv, ['anna@customer.com'])).toBe(false)
  })
  it('invited without the Hub: as owner', () => {
    const off = { ...ienv, HUB_ENABLED: 'false' }
    expect(mayOpen('invited', { sub: 'anna@customer.com', role: 'user' }, 'bob@example.com', off, ['anna@customer.com'])).toBe(false)
    expect(mayOpen('invited', { sub: 'bob@example.com', role: 'user' }, 'bob@example.com', off, [])).toBe(true)
  })
  it('a Hub viewer still cannot open a domain app', () => {
    expect(mayOpen('domain', { sub: 'anna@customer.com', role: 'user' }, 'bob@example.com', ienv, ['anna@customer.com'])).toBe(false)
  })
  it('accessOfLabel and APPS_ACCESS_DEFAULT accept invited; it ranks below owner', () => {
    expect(accessOfLabel('Invited', env())).toEqual({ access: 'invited', invalid: false })
    expect(accessDefault(env({ APPS_ACCESS_DEFAULT: 'invited' }))).toBe('invited')
    expect(mostRestrictive(['domain', 'invited'], env())).toBe('invited')
    expect(mostRestrictive(['invited', 'owner'], env())).toBe('owner')
  })
})
