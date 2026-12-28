import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { newKeyPair, signProof, verifyProof, signKeys, verifyKeys, signPass, verifyPass, peek, PROOF_SECONDS, type DockerPass } from '../../../services/login/seal'
import { principalCheck } from '../../../services/executor/wire'
import type { Principal } from '../../../services/principal'

const k = newKeyPair()
const pub = createPublicKey(k.publicPem)
const ANN: Principal = { sub: 'ann@x.test', role: 'user', via: 'session' }
const T = 1_800_000_000_000
const S = T / 1000
const LINES = ['ssh-ed25519 AAAA ann@laptop']

/** Signed with the right key, whatever the payload says: what a check after the signature has to refuse */
const sealed = (payload: string) => `${payload}.${sign(null, Buffer.from(payload), k.privateKey).toString('base64url')}`
const said = (more: Record<string, unknown>) => sealed(JSON.stringify({ ...ANN, iat: S, exp: S + 60, for: 'executor', ...more }))
const check = (text: string | undefined, later = 0) => verifyProof(text, pub, principalCheck, T + later)

describe('a proof', () => {
  it('lasts 60 seconds', () => { expect(PROOF_SECONDS).toBe(60) })

  it('gives back the principal, and nothing of its own', () => {
    expect(check(signProof(ANN, k.privateKey, T), 59_000)).toEqual({ principal: ANN, exp: S + 60 })
  })

  it.each([
    ['expired', (t: string) => t, 60_000, 'expired'],
    ['a changed name', (t: string) => t.replace('ann@', 'eve@'), 0, 'signature'],
    ['no signature', (t: string) => t.slice(0, t.lastIndexOf('.')), 0, 'malformed'],
    ['nothing', () => undefined, 0, 'missing'],
    ['an empty text', () => '', 0, 'missing'],
    ['an empty signature', (t: string) => t.slice(0, t.lastIndexOf('.') + 1), 0, 'malformed'],
    ['a signature cut short', (t: string) => t.slice(0, -1), 0, 'malformed'],
    ['a longer signature', (t: string) => `${t}A`, 0, 'malformed'],
    ['a padded signature', (t: string) => `${t}==`, 0, 'malformed'],
    ['a character past base64url', (t: string) => `${t.slice(0, -1)}+`, 0, 'malformed'],
    ['a newline after it', (t: string) => `${t}\n`, 0, 'malformed'],
    ['no payload', (t: string) => t.slice(t.lastIndexOf('.')), 0, 'malformed'],
    ['a character past ASCII', (t: string) => t.replace('ann@', 'ánn@'), 0, 'malformed'],
  ])('refuses: %s', (_n, change, later, refused) => {
    expect(check(change(signProof(ANN, k.privateKey, T)), later)).toEqual({ refused })
  })

  it('takes one spelling of a signature only: the unused bits of its last character are zero', () => {
    const t = signProof(ANN, k.privateKey, T)
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const other = t.slice(0, -1) + abc[abc.indexOf(t.slice(-1)) + 1]
    const bytes = (s: string) => Buffer.from(s.slice(s.lastIndexOf('.') + 1), 'base64url')
    expect(bytes(other)).toEqual(bytes(t))
    expect(check(other)).toEqual({ refused: 'malformed' })
  })

  it('refuses another key', () => {
    expect(check(signProof(ANN, newKeyPair().privateKey, T))).toEqual({ refused: 'signature' })
  })

  it('refuses a key that is not Ed25519, or none, instead of throwing', () => {
    const t = signProof(ANN, k.privateKey, T)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
    const x25519 = generateKeyPairSync('x25519').publicKey
    for (const key of [rsa, x25519, undefined as unknown as KeyObject]) {
      expect(verifyProof(t, key, principalCheck, T)).toEqual({ refused: 'signature' })
      expect(verifyKeys(signKeys('ann@x.test', LINES, k.privateKey, T), key, T)).toEqual({ refused: 'signature' })
    }
  })

  it('looks at nothing before the signature', () => {
    const forged = `${JSON.stringify({ for: 'ssh-keys', exp: 0 })}.${'A'.repeat(86)}`
    expect(check(forged)).toEqual({ refused: 'signature' })
    expect(check(`not JSON.${'A'.repeat(86)}`)).toEqual({ refused: 'signature' })
  })

  it('may be from up to 5 s ahead of this clock, not more', () => {
    const t = signProof(ANN, k.privateKey, T)
    expect(check(t, -5_000)).toEqual({ principal: ANN, exp: S + 60 })
    expect(check(t, -5_001)).toEqual({ refused: 'expired' })
  })

  it.each([
    ['not JSON', () => sealed('hello'), 'malformed'],
    ['not an object', () => sealed('null'), 'malformed'],
    ['a list', () => sealed('[1]'), 'malformed'],
    ['no `for`', () => said({ for: undefined }), 'wrong use'],
    ['no time', () => said({ exp: undefined }), 'malformed'],
    ['a time that is text', () => said({ iat: String(S) }), 'malformed'],
    ['an end that is text', () => said({ exp: String(S + 60) }), 'malformed'],
    ['times that are no whole seconds', () => said({ iat: S + 0.5, exp: S + 60.5 }), 'malformed'],
    ['a longer life than a proof has', () => said({ exp: S + 3600 }), 'malformed'],
    ['an unknown role', () => said({ role: 'system' }), 'malformed'],
    ['a key of its own', () => said({ extra: 1 }), 'malformed'],
  ])('refuses, though signed: %s', (_n, make, refused) => {
    expect(check(make())).toEqual({ refused })
  })

  it('says the first thing that is wrong: the use, then the time, then the shape', () => {
    expect(verifyKeys(signProof(ANN, k.privateKey, T), pub, T + 60_000)).toEqual({ refused: 'wrong use' })
    expect(check(said({ role: 'system' }), 60_000)).toEqual({ refused: 'expired' })
  })

  it('refuses what is not a text', () => {
    for (const v of [1, null, {}, ['a.b']]) expect(check(v as unknown as string)).toEqual({ refused: 'malformed' })
  })

  it('keeps its own times and use whatever the principal carries', () => {
    const t = signProof({ ...ANN, iat: 0, exp: S + 9999, for: 'ssh-keys' } as Principal, k.privateKey, T)
    expect(check(t)).toEqual({ principal: ANN, exp: S + 60 })
  })

  it('a creator token with 3000 names of 67 characters stays under 262144 bytes', () => {
    const creator = Array.from({ length: 3000 }, (_, i) => `p9m-${String(i).padStart(4, '0')}${'a'.repeat(59)}`)
    const p: Principal = { ...ANN, via: 'token', tokenId: 'a1', creator }
    const t = signProof(p, k.privateKey, T)
    expect(Buffer.byteLength(t)).toBeLessThan(262144 - 4096)
    expect(check(t)).toEqual({ principal: p, exp: S + 60 })
  })

  it('a name with accents: only ASCII in the text, and it comes back unchanged', () => {
    const p: Principal = { ...ANN, sub: 'Ángyás Őz \u{1f600}@x.test' }
    const t = signProof(p, k.privateKey, T)
    expect(t).toMatch(/^[\x20-\x7e]+$/)
    expect(check(t)).toEqual({ principal: p, exp: S + 60 })
  })
})

describe('a key statement', () => {
  it('gives back the owner and the lines', () => {
    expect(verifyKeys(signKeys('ann@x.test', LINES, k.privateKey, T), pub, T + 59_000)).toEqual({ owner: 'ann@x.test', lines: LINES })
  })

  it('may say that there are no keys', () => {
    expect(verifyKeys(signKeys('ann@x.test', [], k.privateKey, T), pub, T)).toEqual({ owner: 'ann@x.test', lines: [] })
  })

  it('ends like a proof: an old one brings no removed key back', () => {
    expect(verifyKeys(signKeys('ann@x.test', LINES, k.privateKey, T), pub, T + 60_000)).toEqual({ refused: 'expired' })
  })

  it('refuses a changed line and another key', () => {
    const t = signKeys('ann@x.test', LINES, k.privateKey, T)
    expect(verifyKeys(t.replace('AAAA', 'BBBB'), pub, T)).toEqual({ refused: 'signature' })
    expect(verifyKeys(t, createPublicKey(newKeyPair().publicPem), T)).toEqual({ refused: 'signature' })
    expect(verifyKeys('', pub, T)).toEqual({ refused: 'missing' })
  })

  it.each([
    ['no owner', { lines: LINES }],
    ['an empty owner', { owner: '', lines: LINES }],
    ['lines that are no list', { owner: 'ann@x.test', lines: 'x' }],
    ['a line that is no text', { owner: 'ann@x.test', lines: [1] }],
  ])('refuses, though signed: %s', (_n, body) => {
    expect(verifyKeys(sealed(JSON.stringify({ ...body, iat: S, exp: S + 60, for: 'ssh-keys' })), pub, T)).toEqual({ refused: 'malformed' })
  })

  it('refuses a key statement given as a proof, and a proof given as a statement', () => {
    expect(check(signKeys('ann@x.test', LINES, k.privateKey, T))).toEqual({ refused: 'wrong use' })
    expect(verifyKeys(signProof(ANN, k.privateKey, T), pub, T)).toEqual({ refused: 'wrong use' })
  })
})

describe('what a client certificate opens, for p9m-gateway', () => {
  const PASSES: DockerPass[] = [{ to: 'a key', sub: 'ann@x.test', role: 'user' }, { to: 'a key', sub: 'admin', role: 'admin' }, { to: 'a key', sub: 'ann@x.test', role: 'user', program: 'p9m-shop' }]
  it("gives back the owner or the program's sandbox, and the key it is for; for 60 seconds", () => {
    for (const p of PASSES) {
      expect(verifyPass(signPass(p, k.privateKey, T), pub, T + 59_000)).toEqual(p)
      expect(verifyPass(signPass(p, k.privateKey, T), pub, T + 60_000)).toEqual({ refused: 'expired' })
    }
  })
  it('refuses a changed one, another key, and what was signed for something else', () => {
    const t = signPass(PASSES[2], k.privateKey, T)
    expect(verifyPass(t.replace('p9m-shop', 'p9m-mine'), pub, T)).toEqual({ refused: 'signature' })
    expect(verifyPass(t, createPublicKey(newKeyPair().publicPem), T)).toEqual({ refused: 'signature' })
    for (const other of [signProof(ANN, k.privateKey, T), signKeys('ann@x.test', LINES, k.privateKey, T)]) expect(verifyPass(other, pub, T)).toEqual({ refused: 'wrong use' })
    expect(check(t)).toEqual({ refused: 'wrong use' })
    expect(verifyKeys(t, pub, T)).toEqual({ refused: 'wrong use' })
  })
  it.each([
    { sub: 'ann@x.test', role: 'user' }, { to: '', sub: 'ann@x.test', role: 'user' }, { to: 'a key' }, { to: 'a key', program: 'p9m-shop' }, { to: 'a key', sub: 'ann@x.test' }, { to: 'a key', sub: 'ann@x.test', role: 'owner' }, { to: 'a key', sub: '', role: 'admin' },
    { to: 'a key', sub: 'ann@x.test', role: 'user', program: '' }, { to: 'a key', sub: 'ann@x.test', role: 'user', program: ['p9m-shop'] }, { to: 'a key', sub: 'ann@x.test', role: 'user', program: null }, { to: 'a key', program: 'p9m-shop', role: 'admin' },
  ])('refuses, though signed: %j', body => {
    expect(verifyPass(sealed(JSON.stringify({ ...body, iat: S, exp: S + 60, for: 'docker-keys' })), pub, T)).toEqual({ refused: 'malformed' })
  })
})

describe('peek', () => {
  it('reads what a sealed text says, without a key', () => {
    expect(peek<Principal & { exp: number }>(signProof(ANN, k.privateKey, T))).toMatchObject({ ...ANN, exp: S + 60 })
  })

  it.each(['', 'x', 'x.y', `hello.${'A'.repeat(86)}`, `1.${'A'.repeat(86)}`])('is null for %j', text => {
    expect(peek(text)).toBeNull()
  })

  it('is null for what is not a text', () => {
    for (const v of [undefined, null, 1, {}]) expect(peek(v as unknown as string)).toBeNull()
  })
})
