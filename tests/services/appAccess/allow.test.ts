import { describe, it, expect } from 'vitest'
import { parseAllow, allowedBy } from '../../../services/appAccess/allow'

describe('p9m.allow: the label', () => {
  it('none or empty: nobody, not invalid', () => { for (const l of [undefined, '', ' ', ' , ']) expect(parseAllow(l)).toEqual({ allow: [], invalid: false }) })
  it('emails and @domains, trimmed, lower-cased', () => {
    expect(parseAllow(' Anna@Customer.com , @Partner.org')).toEqual({ allow: ['anna@customer.com', '@partner.org'], invalid: false })
  })
  it("an apostrophe in an address is valid (o'brien@customer.com)", () => {
    expect(parseAllow("O'Brien@Customer.com,ok@c.com")).toEqual({ allow: ["o'brien@customer.com", 'ok@c.com'], invalid: false })
  })
  it('one bad entry: the whole label is invalid', () => {
    for (const bad of ['anna', '@', 'partner.org', '@partner', 'a@b', 'a b@c.com', '*@c.com', '@*.c.com', 'a@@c.com', '<a@c.com>'])
      expect(parseAllow(`ok@c.com,${bad}`), bad).toEqual({ allow: [], invalid: true })
    expect(parseAllow(Array.from({ length: 201 }, (_, i) => `u${i}@c.com`).join(','))).toEqual({ allow: [], invalid: true })
    expect(parseAllow(Array.from({ length: 200 }, (_, i) => `u${i}@c.com`).join(',')).allow).toHaveLength(200)
  })
})

describe('p9m.allow: a person', () => {
  const allow = ['anna@customer.com', '@partner.org']
  it('listed by address or by exact domain, whatever the case', () => {
    expect(allowedBy('Anna@Customer.com', allow)).toBe(true)
    expect(allowedBy('bob@partner.org', allow)).toBe(true)
  })
  it('anyone else: no', () => {
    for (const s of ['ann@customer.com', 'x@sub.partner.org', 'x@partner.org.evil.io', 'partner.org', '', 'admin']) expect(allowedBy(s, allow), s).toBe(false)
    expect(allowedBy('anna@customer.com', [])).toBe(false)
  })
})
