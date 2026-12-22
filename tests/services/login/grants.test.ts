import { describe, it, expect } from 'vitest'
import { createGrants, GRANT_MAX, GRANT_TTL_MS } from '../../../services/login/grants'

const T = 1_800_000_000_000
const ANN = { owner: 'ann@x.test', for: { kind: 'sandbox', sandbox: 'p9m-a' } } as const

describe('grants', () => {
  it('live 15 minutes, at most 10,000 at once', () => { expect([GRANT_TTL_MS, GRANT_MAX]).toEqual([15 * 60_000, 10_000]) })

  it('a code of 32 random bytes gives back what was agreed, once', () => {
    const g = createGrants(() => T)
    const code = g.make(ANN)!
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(g.make(ANN)).not.toBe(code)
    expect(g.take(code)).toEqual(ANN)
    expect(g.take(code)).toBeNull()
  })

  it('an unknown code is nothing', () => {
    const g = createGrants(() => T)
    g.make(ANN)
    for (const c of ['', 'x', '__proto__']) expect(g.take(c)).toBeNull()
  })

  it('ends after 15 minutes', () => {
    let now = T
    const g = createGrants(() => now)
    const [a, b] = [g.make(ANN)!, g.make(ANN)!]
    now = T + GRANT_TTL_MS - 1
    expect(g.take(a)).toEqual(ANN)
    now = T + GRANT_TTL_MS
    expect(g.take(b)).toBeNull()
  })

  it('full: no more until some are used or over', () => {
    let now = T
    const g = createGrants(() => now)
    const first = g.make(ANN)!
    for (let i = 1; i < GRANT_MAX; i++) g.make(ANN)
    expect(g.make(ANN)).toBeNull()
    expect(g.take(first)).toEqual(ANN)
    expect(g.make(ANN)).not.toBeNull()
    expect(g.make(ANN)).toBeNull()
    now = T + GRANT_TTL_MS
    expect(g.make(ANN)).not.toBeNull()
  })

  it('clear: none is left', () => {
    const g = createGrants(() => T)
    const code = g.make(ANN)!
    g.clear()
    expect(g.take(code)).toBeNull()
  })
})
