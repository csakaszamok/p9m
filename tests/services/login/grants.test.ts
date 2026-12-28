import { describe, it, expect } from 'vitest'
import { createGrants, GRANT_MAX, GRANT_MAX_PER_OWNER, GRANT_TTL_MS } from '../../../services/login/grants'

const T = 1_800_000_000_000
const ANN = { owner: 'ann@x.test', admin: false, for: { kind: 'sandbox', sandbox: 'p9m-a' } } as const

describe('grants', () => {
  it('live 15 minutes, at most 10,000 at once and 100 of one owner', () => { expect([GRANT_TTL_MS, GRANT_MAX, GRANT_MAX_PER_OWNER]).toEqual([15 * 60_000, 10_000, 100]) })

  it('a code of 32 random bytes gives back what was agreed, once', () => {
    const g = createGrants(() => T)
    const code = g.make(ANN)!
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(g.make(ANN)).not.toBe(code)
    expect(g.take(code)).toEqual(ANN)
    expect(g.take(code)).toBeNull()
  })

  it('with a time of its own; some: while one still works', () => {
    let now = T
    const g = createGrants(() => now, 1000)
    expect(g.some()).toBe(false)
    const [a, b] = [g.make(ANN)!, g.make(ANN)!]
    expect([g.some(), g.take(a), g.some()]).toEqual([true, ANN, true])
    now = T + 1000
    expect([g.some(), g.take(b)]).toEqual([false, null])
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

  it('full: no more until some are used or over', { timeout: 60_000 }, () => {
    let now = T
    const g = createGrants(() => now)
    const first = g.make(ANN)!
    for (let i = 1; i < GRANT_MAX; i++) expect(g.make({ ...ANN, owner: `u${i % 200}` })).not.toBeNull()
    expect(g.make(ANN)).toBeNull()
    expect(g.take(first)).toEqual(ANN)
    expect(g.make(ANN)).not.toBeNull()
    expect(g.make(ANN)).toBeNull()
    now = T + GRANT_TTL_MS
    expect(g.make(ANN)).not.toBeNull()
  })

  it('one owner has 100 waiting at most; the others go on', () => {
    const g = createGrants(() => T)
    const first = g.make(ANN)!
    for (let i = 1; i < GRANT_MAX_PER_OWNER; i++) expect(g.make(ANN)).not.toBeNull()
    expect(g.make(ANN)).toBeNull()
    expect(g.make({ ...ANN, owner: 'bob@x.test' })).not.toBeNull()
    g.take(first)
    expect(g.make(ANN)).not.toBeNull()
  })

  it("what tokens left counts apart: they do not use up what the user agrees to in the browser", () => {
    const g = createGrants(() => T)
    const ofToken = (tokenId: string) => ({ ...ANN, tokenId, for: { kind: 'keys', sandbox: 'p9m-a' } }) as const
    for (let i = 0; i < GRANT_MAX_PER_OWNER; i++) expect(g.make(ofToken(`t${i % 7}`))).not.toBeNull()
    expect(g.make(ofToken('t8'))).toBeNull()
    expect(g.take(g.make(ANN)!)).toEqual(ANN)
  })

  it('a clock set back does not make one last longer: it is over', () => {
    let now = T
    const g = createGrants(() => now)
    const code = g.make(ANN)!
    now = T - 1
    expect(g.take(code)).toBeNull()
  })

  it('clear: none is left', () => {
    const g = createGrants(() => T)
    const code = g.make(ANN)!
    g.clear()
    expect(g.take(code)).toBeNull()
  })
})
