import { describe, it, expect } from 'vitest'
import { canonical, hashOf, outcomeOf, ZERO_HASH, SYSTEM, ANONYMOUS } from '../../../services/audit/event'
import type { AuditEvent } from '../../../services/audit/event'

const base = (): Omit<AuditEvent, 'hash'> => ({
  v: 1, seq: 1, at: '2026-12-15T10:00:00.000Z', action: 'sandbox.create', outcome: 'ok',
  status: 200, channel: 'api', actor: { sub: 'alice' }, prev: ZERO_HASH,
})

describe('canonical', () => {
  it('sorts keys at every level and leaves out undefined', () => {
    expect(canonical({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe('{"a":{"c":[3,{"e":2,"f":1}],"d":2},"b":1}')
    expect(canonical({ a: 1, b: undefined })).toBe('{"a":1}')
  })
})

describe('hashOf', () => {
  it('is 64 lower-case hex', () => {
    expect(hashOf(ZERO_HASH, base())).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes with prev and with any field', () => {
    const h = hashOf(ZERO_HASH, base())
    expect(hashOf('1'.repeat(64), base())).not.toBe(h)
    expect(hashOf(ZERO_HASH, { ...base(), seq: 2 })).not.toBe(h)
    expect(hashOf(ZERO_HASH, { ...base(), actor: { sub: 'bob' } })).not.toBe(h)
  })

  it('ignores key order', () => {
    const a = base()
    const b = Object.fromEntries(Object.entries(a).reverse()) as Omit<AuditEvent, 'hash'>
    expect(hashOf(ZERO_HASH, b)).toBe(hashOf(ZERO_HASH, a))
  })
})

describe('outcomeOf', () => {
  it('maps statuses', () => {
    for (const s of [200, 204, 302]) expect(outcomeOf(s)).toBe('ok')
    for (const s of [401, 403, 423]) expect(outcomeOf(s)).toBe('denied')
    for (const s of [400, 404, 409, 500, 503]) expect(outcomeOf(s)).toBe('failed')
  })
})

describe('constants', () => {
  it('names the fixed actors', () => {
    expect(ZERO_HASH).toBe('0'.repeat(64))
    expect(SYSTEM).toEqual({ sub: 'system' })
    expect(ANONYMOUS).toEqual({ sub: 'anonymous' })
  })
})
