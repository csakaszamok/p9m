import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseGrant, grantCovers, grantProblem, validateGrants, nameTakenByGrant, readGrantsFrom, writeGrantsTo, grantContextFor } from '../../services/appNames'

const env = { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv
const ctx = (o: Partial<{ rawNames: string[]; others: string[]; env: NodeJS.ProcessEnv }> = {}) => ({ rawNames: ['shop', 'aaa-api'], others: [], env, ...o })

describe('app names: a grant', () => {
  it('a name or a pattern', () => {
    expect(parseGrant('aaa')).toEqual({ kind: 'name', stem: 'aaa' })
    expect(parseGrant('aaa-*')).toEqual({ kind: 'pattern', stem: 'aaa' })
    for (const bad of ['Aaa*', '*', '-aaa', 'aaa-', 'a*b', 'aaa-*-x', 'a.b', 'a'.repeat(64), '', 'aaa*', 'a b']) expect(parseGrant(bad), bad).toBeNull()
  })
  it('what it covers', () => {
    for (const l of ['aaa-api', 'aaa-x-y']) expect(grantCovers('aaa-*', l), l).toBe(true)
    for (const l of ['aaa', 'aaa-', 'aaab-x', 'x-aaa-api', 'aaa-x-']) expect(grantCovers('aaa-*', l), l).toBe(false)
    expect(grantCovers('aaa', 'aaa')).toBe(true)
    expect(grantCovers('aaa', 'aaa-x')).toBe(false)
  })
})

describe('app names: what may not be granted', () => {
  it("another sandbox's addresses, strictly", () => {
    for (const g of ['shop-web', 'shop-*', 'aaa-*', 'aaa-api-x', 'aaa-api-*']) expect(grantProblem(g, ctx()), g).not.toBeNull()
  })
  it("Purgatorium's own names, and the TCP names", () => {
    for (const g of ['hub', 'p9m', 'www', 'sbx', 'registry', 'x-tcp', 'x-docker']) expect(grantProblem(g, ctx()), g).not.toBeNull()
    expect(grantProblem('console', ctx({ env: { ...env, UI_HOST: 'console.example.com' } }))).not.toBeNull()
  })
  it("another sandbox's grants", () => {
    for (const g of ['bbb-x', 'bbb-*', 'bbb-x-*']) expect(grantProblem(g, ctx({ others: ['bbb-*'] })), g).not.toBeNull()
    expect(grantProblem('bbb', ctx({ others: ['bbb'] }))).not.toBeNull()
  })
  it('anything else may be', () => {
    for (const g of ['zzz', 'zzz-*', 'bbb']) expect(grantProblem(g, ctx({ others: ['bbb-*'] })), g).toBeNull()
  })
  it('validateGrants: trimmed, lower-cased, no duplicates, at most 20, one bad refuses all', () => {
    expect(validateGrants([' AAA ', 'aaa'], ctx())).toEqual({ ok: ['aaa'] })
    expect(validateGrants(Array.from({ length: 21 }, (_, i) => `n${i}`), ctx())).toHaveProperty('error')
    const r = validateGrants(['zzz', 'shop-web'], ctx())
    expect(r).toHaveProperty('error')
    expect((r as { error: string }).error).toContain('shop-web')
  })
})

describe('app names: a sandbox name a grant holds', () => {
  it('cannot be created', () => {
    for (const n of ['aaa', 'aaa-x', 'aaa-x-y']) expect(nameTakenByGrant(n, ['aaa-*']), n).toBe('aaa-*')
    expect(nameTakenByGrant('aaab', ['aaa-*'])).toBeNull()
    expect(nameTakenByGrant('shop', ['shop-web'])).toBe('shop-web')
    expect(nameTakenByGrant('zzz', ['shop-web'])).toBeNull()
  })
})

describe('app names: stored with the sandbox', () => {
  it('written and read back; missing or invalid: none', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-'))
    expect(readGrantsFrom(dir)).toEqual([])
    writeGrantsTo(dir, ['aaa', 'aaa-*'])
    expect(readGrantsFrom(dir)).toEqual(['aaa', 'aaa-*'])
    fs.writeFileSync(path.join(dir, 'app-names.json'), 'nope')
    expect(readGrantsFrom(dir)).toEqual([])
    fs.writeFileSync(path.join(dir, 'app-names.json'), JSON.stringify({ names: 'x' }))
    expect(readGrantsFrom(dir)).toEqual([])
    fs.writeFileSync(path.join(dir, 'app-names.json'), JSON.stringify({ names: ['ok', 'Bad*'] }))
    expect(readGrantsFrom(dir)).toEqual(['ok'])
  })
})

describe('app names: read once while the file stays the same', () => {
  it('not read again unchanged; a save or a hand edit is seen at once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anc-'))
    writeGrantsTo(dir, ['aaa'])
    const read = vi.spyOn(fs, 'readFileSync')
    try {
      expect(readGrantsFrom(dir)).toEqual(['aaa'])
      const n = read.mock.calls.length
      expect(readGrantsFrom(dir)).toEqual(['aaa'])
      expect(read.mock.calls.length).toBe(n)
      writeGrantsTo(dir, ['bbb'])   // same size, maybe the same millisecond: still seen
      expect(readGrantsFrom(dir)).toEqual(['bbb'])
      fs.writeFileSync(path.join(dir, 'app-names.json'), JSON.stringify({ names: ['ccc', 'ddd'] }))
      expect(readGrantsFrom(dir)).toEqual(['ccc', 'ddd'])
      fs.rmSync(path.join(dir, 'app-names.json'))
      expect(readGrantsFrom(dir)).toEqual([])
    } finally { read.mockRestore() }
  })
})

describe('app names: the context a grant is checked in', () => {
  it("includes the sandbox's own raw name (a grant inside its own prefix is a problem); other sandboxes' grants only", () => {
    const c = grantContextFor('p9m-shop', ['p9m-shop', 'p9m-x'], [{ sandbox: 'p9m-shop', grant: 'zzz' }, { sandbox: 'p9m-x', grant: 'bbb-*' }], env)
    expect(c.rawNames.sort()).toEqual(['shop', 'x'])
    expect(c.others).toEqual(['bbb-*'])
    expect(grantProblem('shop-*', c)).not.toBeNull()
    expect(grantProblem('shop', c)).toBeNull()
  })
})
