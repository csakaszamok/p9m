import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
const S = createRequire(import.meta.url)('../../ui/shell.js')

describe('searchTarget: where the app bar search goes', () => {
  it('the sandbox lists filter in place', () => {
    expect(S.searchTarget('shop', 'mine')).toBeNull()
    expect(S.searchTarget('shop', 'all')).toBeNull()
  })
  it('elsewhere, to My sandboxes, encoded', () => {
    expect(S.searchTarget(' a&b #c ', 'tokens')).toBe('/?q=a%26b%20%23c')
    expect(S.searchTarget('x', 'overview')).toBe('/?q=x')
  })
  it('nothing typed, nowhere', () => {
    expect(S.searchTarget('   ', 'overview')).toBeNull()
  })
})

describe('certificateMark: the shield beside the account button', () => {
  const now = Date.parse('2027-12-27T12:00:00Z'), day = 86400_000
  const until = (days: number) => ({ name: 'Phone', expires_at: new Date(now + days * day).toISOString() })
  it('green with the name and the end, yellow in the last 30 days', () => {
    const m = S.certificateMark(until(200), now)
    expect(m.soon).toBe(false)
    expect(m.line).toContain('Client certificate (mTLS): Phone, valid until')
    expect(S.certificateMark(until(30), now).soon).toBe(false)
    expect(S.certificateMark(until(29), now)).toMatchObject({ soon: true, line: expect.stringContaining('get a new one') })
  })
  it('no shield without one, or with one that is over or not readable', () => {
    for (const c of [null, undefined, until(0), until(-1), { name: 'x', expires_at: 'soon' }, { name: 'x' }]) expect(S.certificateMark(c, now)).toBeNull()
  })
})

describe('shell.js', () => {
  it('is served', async () => {
    const asset = (await import('../../routes/assets/[file]/GET')).default
    const res = await asset(new Request('http://x/assets/shell.js'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/javascript/)
  })
})

describe('typing: Esc in a field belongs to the field, not to the details', () => {
  it('text fields, text areas and selects are typing', () => {
    expect(S.typing({ tagName: 'INPUT', type: 'text' })).toBe(true)
    expect(S.typing({ tagName: 'INPUT', type: 'search' })).toBe(true)
    expect(S.typing({ tagName: 'TEXTAREA' })).toBe(true)
    expect(S.typing({ tagName: 'SELECT' })).toBe(true)
    expect(S.typing({ tagName: 'DIV', isContentEditable: true })).toBe(true)
  })
  it('buttons, checkboxes and the page are not', () => {
    expect(S.typing({ tagName: 'BUTTON' })).toBe(false)
    expect(S.typing({ tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(S.typing({ tagName: 'BODY' })).toBe(false)
    expect(S.typing(null)).toBe(false)
  })
})
