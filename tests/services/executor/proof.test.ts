import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { proofCheck, type ProofCheck } from '../../../services/executor/proof'
import { newKeyPair, signKeys, signPass, signProof } from '../../../services/login/seal'
import type { Principal } from '../../../services/principal'
import { writeFileAtomic } from '../../../services/atomicWrite'

const T = Date.UTC(2026, 11, 22, 12)
const ANN: Principal = { sub: 'ann@x.test', role: 'user', via: 'session' }
const LINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA laptop'
let dir: string, keyFile: string, now: number, reads: number
let warned: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-proof-'))
  keyFile = path.join(dir, 'public.pem')
  now = T
  reads = 0
  warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { warned.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }) })

const make = (): ProofCheck => proofCheck({ keyFile, now: () => now, read: f => { reads++; return fs.readFileSync(f, 'utf8') } })
/** As p9m-login does at its start: a new key, in place of the old file */
function restart() {
  const k = newKeyPair()
  writeFileAtomic(keyFile, k.publicPem, { mode: 0o444 })
  return { prove: (p: Principal, at = now) => signProof(p, k.privateKey, at), keys: (owner: string, lines: string[], at = now) => signKeys(owner, lines, k.privateKey, at) }
}
const refusal = (f: () => unknown) => { try { f() } catch (err) { const e = err as { status?: number; rule?: string }; return [e.status, e.rule] } return 'taken' }

describe('who a proof is for', () => {
  it("is the proof's principal, with no iat, exp or for", () => {
    const l = restart()
    expect(make().check(l.prove(ANN))).toEqual(ANN)
  })
  it('missing, empty, not sealed, changed, old, or for something else: 401 with the reason only', () => {
    const l = restart(), c = make()
    expect(refusal(() => c.check(undefined))).toEqual([401, 'proof: missing'])
    expect(refusal(() => c.check(''))).toEqual([401, 'proof: missing'])
    expect(refusal(() => c.check('{"sub":"admin"}'))).toEqual([401, 'proof: malformed'])
    expect(refusal(() => c.check(l.prove(ANN).replace('ann@', 'bob@')))).toEqual([401, 'proof: signature'])
    expect(refusal(() => c.check(l.prove(ANN, T - 60_000)))).toEqual([401, 'proof: expired'])
    expect(refusal(() => c.check(l.keys(ANN.sub, [])))).toEqual([401, 'proof: wrong use'])
  })
})

describe('what a client certificate opens', () => {
  it("p9m-login's word on it; anything else 403 with the reason only, 503 without a key", () => {
    const keys = newKeyPair(), c = make(), pass = { to: 'a key', sub: 'ann@x.test', role: 'user' as const, program: 'p9m-shop' }
    expect(refusal(() => c.pass(signPass(pass, keys.privateKey, now)))[0]).toBe(503)
    writeFileAtomic(keyFile, keys.publicPem, { mode: 0o444 })
    expect(c.pass(signPass(pass, keys.privateKey, now))).toEqual(pass)
    for (const [text, why] of [[signPass(pass, keys.privateKey, now - 60_000), 'expired'], [signProof(ANN, keys.privateKey, now), 'wrong use'], ['x', 'malformed']]) {
      expect(() => c.pass(text)).toThrow(`pass: ${why}`)
      expect(refusal(() => c.pass(text))[0]).toBe(403)
    }
  })
})

describe('the key file', () => {
  it('a new key after a restart of the login service: the first proof passes', () => {
    const before = restart(), c = make()
    expect(c.check(before.prove(ANN))).toEqual(ANN)
    const after = restart()
    expect(c.check(after.prove(ANN))).toEqual(ANN)
    expect(refusal(() => c.check(before.prove(ANN)))).toEqual([401, 'proof: signature'])
  })
  it('the key changed within the same second as the last read: the first proof under the new key passes', () => {
    const c = make()
    // The clock stands still: whether to read is told by the file, not by the time since the last read
    for (let i = 0; i < 5; i++) expect(c.check(restart().prove(ANN))).toEqual(ANN)
  })
  it('a hundred bad proofs in a second read the key file at most twice', () => {
    restart()
    const c = make(), other = newKeyPair()
    for (let i = 0; i < 100; i++) expect(refusal(() => c.check(signProof(ANN, other.privateKey, now)))).toEqual([401, 'proof: signature'])
    expect(reads).toBeLessThanOrEqual(2)
  })
  it('not there yet: 503, and the first proof after it came passes', () => {
    const c = make(), k = newKeyPair()
    expect(refusal(() => c.check(signProof(ANN, k.privateKey, now)))).toEqual([503, 'the login service has not started yet'])
    expect(refusal(() => c.keys(signKeys(ANN.sub, [], k.privateKey, now), ANN.sub))).toEqual([503, 'the login service has not started yet'])
    expect(c.check(restart().prove(ANN))).toEqual(ANN)
  })
  it('empty, half-written, or no ed25519 key: as if not there, and the right one counts once it is', () => {
    const k = newKeyPair()
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }) as string
    const ed448 = generateKeyPairSync('ed448').publicKey.export({ type: 'spki', format: 'pem' }) as string
    for (const bad of ['', k.publicPem.slice(0, 60), 'x', rsa, ed448]) {
      fs.writeFileSync(keyFile, bad)
      const c = make()
      expect(refusal(() => c.check(signProof(ANN, k.privateKey, now))), bad.slice(0, 20)).toEqual([503, 'the login service has not started yet'])
      fs.writeFileSync(keyFile, k.publicPem)
      expect(c.check(signProof(ANN, k.privateKey, now))).toEqual(ANN)
      fs.rmSync(keyFile)
    }
  })
  it('one that turns bad or goes away does not take the good key along', () => {
    const l = restart(), c = make(), other = newKeyPair()
    c.check(l.prove(ANN))
    for (const spoil of [() => fs.writeFileSync(path.join(dir, 'half'), '-----BEGIN'), () => fs.rmSync(keyFile)]) {
      spoil()
      if (fs.existsSync(path.join(dir, 'half'))) fs.renameSync(path.join(dir, 'half'), keyFile)
      expect(refusal(() => c.check(signProof(ANN, other.privateKey, now)))).toEqual([401, 'proof: signature'])
      expect(c.check(l.prove(ANN))).toEqual(ANN)
    }
  })
  it('gone between the look and the read: asked again at the next one', () => {
    const l = restart()
    let fail = true
    const c = proofCheck({ keyFile, now: () => now, read: f => { if (fail) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.readFileSync(f, 'utf8') } })
    expect(refusal(() => c.check(l.prove(ANN)))).toEqual([503, 'the login service has not started yet'])
    fail = false
    expect(c.check(l.prove(ANN))).toEqual(ANN)
  })
  it('what is wrong with it is said once, without what is in it', () => {
    fs.writeFileSync(keyFile, 'SECRET')
    const c = make()
    for (let i = 0; i < 3; i++) refusal(() => c.check(signProof(ANN, newKeyPair().privateKey, now)))
    expect(warned).toHaveBeenCalledTimes(1)
    expect(String(warned.mock.calls[0][0])).not.toContain('SECRET')
  })
})

describe("an owner's keys", () => {
  it('are taken from a statement for that owner', () => {
    const l = restart(), c = make()
    expect(c.keys(l.keys(ANN.sub, [LINE]), ANN.sub)).toEqual([LINE])
    expect(c.keys(l.keys(ANN.sub, []), ANN.sub)).toEqual([])
  })
  it("a statement of another owner's keys, an unsigned one and an old one are refused", () => {
    const l = restart(), c = make()
    expect(refusal(() => c.keys(l.keys('bob@x.test', [LINE]), ANN.sub))).toEqual([403, "ownerKeys: another owner's"])
    expect(refusal(() => c.keys(l.keys('Ann@x.test', [LINE]), ANN.sub))).toEqual([403, "ownerKeys: another owner's"])
    expect(refusal(() => c.keys(JSON.stringify({ owner: ANN.sub, lines: [LINE] }), ANN.sub))).toEqual([403, 'ownerKeys: malformed'])
    expect(refusal(() => c.keys(l.keys(ANN.sub, [LINE]).replace('laptop', 'mallet'), ANN.sub))).toEqual([403, 'ownerKeys: signature'])
    expect(refusal(() => c.keys(l.keys(ANN.sub, [LINE], T - 60_000), ANN.sub))).toEqual([403, 'ownerKeys: expired'])
    expect(refusal(() => c.keys(l.prove(ANN), ANN.sub))).toEqual([403, 'ownerKeys: wrong use'])
  })
  it('a key line with a newline is refused, though it is signed: it would be a second line of authorized_keys', () => {
    const l = restart(), c = make()
    for (const bad of [`${LINE}\nssh-ed25519 BBBB other`, `${LINE}\r`, `${LINE}\u0000`, '', 'x'.repeat(16 * 1024 + 1)]) {
      expect(refusal(() => c.keys(l.keys(ANN.sub, [LINE, bad]), ANN.sub)), JSON.stringify(bad.slice(0, 80))).toEqual([403, 'ownerKeys: malformed'])
    }
  })
  it('signed with the key of a login service that has just started: passes', () => {
    const c = make()
    restart()
    c.keys(restart().keys(ANN.sub, []), ANN.sub)
    expect(c.keys(restart().keys(ANN.sub, [LINE]), ANN.sub)).toEqual([LINE])
  })
})
