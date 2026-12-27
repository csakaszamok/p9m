import { describe, it, expect, beforeEach } from 'vitest'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import forge from 'node-forge'
import { createLoginCore } from '../../../services/login/core'
import { MAX_CERTIFICATES, type CertificateInfo, type MadeCertificate } from '../../../services/login/certificates'
import { ProofRefused } from '../../../services/login/ops'
import { createSession } from '../../../services/session'

const T = 1_800_000_000_000
const ANN = 'ann@x.test', BOB = 'bob@x.test', BOSS = 'boss@x.test'

let now: number
let env: NodeJS.ProcessEnv
let core: ReturnType<typeof createLoginCore>
const start = () => createLoginCore({ env, now: () => now })
const at = () => path.join(env.LOGIN_DATA_DIR!, 'certificates.json')

beforeEach(() => {
  now = T
  env = {
    LOGIN_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'login-certs-')), ADMIN_TOKEN: 'admin-secret', SESSION_SECRET: 'cert-test-secret',
    HOST_DOMAIN: 'x.test', PUBLIC_URL: 'https://p9m.x.test/',
    OIDC_ISSUER: 'https://accounts.x.test', OIDC_CLIENT_ID: 'cid', OIDC_CLIENT_SECRET: 'csecret', OIDC_ALLOWED_DOMAINS: 'x.test', OIDC_ADMIN_EMAILS: BOSS,
  }
  core = start()
})

const proofOf = (a: Parameters<typeof core.proveNow>[0]) => { const r = core.proveNow(a); if (!r.signedIn) throw new Error('not signed in'); return r.proof }
const session = (sub: string, role: 'user' | 'admin' = 'user') => proofOf({ session: createSession(sub, role, now, env) })
const admin = () => proofOf({ authorization: 'Bearer admin-secret' })
const make = async (proof: string, name = 'phone', owner?: string): Promise<MadeCertificate> => {
  const r = await core.call('certificates.make', { proof, name, ...(owner !== undefined ? { owner } : {}) })
  if ('error' in r) throw new Error(r.error)
  return r
}
/** What a device gets out of the file */
function opened(m: MadeCertificate, password = m.password) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(m.file, 'base64').toString('binary'))), password)
  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]!
  const keys = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]!
  return { certs: certs.map(b => new X509Certificate(forge.pki.certificateToPem(b.cert!))), key: createPrivateKey(forge.pki.privateKeyToPem(keys[0].key!)) }
}
const ca = () => new X509Certificate(JSON.parse(fs.readFileSync(at(), 'utf8')).ca.cert)

describe('client certificates', () => {
  it("one's own: made by our CA for a year, with its key, and without the CA in the file", async () => {
    const m = await make(session(ANN), '  Ann’s phone ')
    expect(m.info).toEqual({ id: expect.stringMatching(/^[4-7][0-9a-f]{31}$/), owner: ANN, name: 'Ann’s phone', created_at: new Date(T).toISOString(), expires_at: new Date(T + 365 * 86_400_000).toISOString(), revoked_at: null })
    expect(m.password).toMatch(/^([a-z2-9]{4}-){3}[a-z2-9]{4}$/)
    const { certs, key } = opened(m)
    expect(certs).toHaveLength(1)
    const [c] = certs
    expect(c.checkPrivateKey(key)).toBe(true)
    expect(c.verify(ca().publicKey)).toBe(true)
    expect(c.checkIssued(ca())).toBe(true)
    expect(c.serialNumber.toLowerCase()).toBe(m.info.id)
    expect(c.subject).toContain(ANN)
    expect(c.ca).toBe(false)
    expect(c.keyUsage).toEqual(['1.3.6.1.5.5.7.3.2']) // client sign-in, and nothing else
    expect(Date.parse(c.validTo)).toBe(Date.parse(m.info.expires_at))
    expect(Date.parse(c.validFrom)).toBeLessThan(T)
    expect(() => opened(m, 'wrong')).toThrow()
  })

  it('the CA is made once, also by two at once and after a restart; it signs no other CA', async () => {
    const [a, b] = await Promise.all([make(session(ANN)), make(session(BOB))])
    const first = ca()
    core = start()
    const c = await make(session(ANN), 'laptop')
    expect(ca().fingerprint256).toBe(first.fingerprint256)
    for (const m of [a, b, c]) expect(opened(m).certs[0].verify(first.publicKey)).toBe(true)
    expect(first.ca).toBe(true)
    expect(first.subject).toMatch(/^CN=Purgatorium p9m\.x\.test [0-9a-f]{8}$/)
    expect(forge.pki.certificateFromPem(first.toString()).getExtension('basicConstraints')).toMatchObject({ cA: true, pathLenConstraint: 0, critical: true })
    expect(await core.call('certificates.list', { proof: admin() })).toHaveLength(3)
  })

  it('none is valid longer than its CA', async () => {
    await make(session(ANN))
    now = Date.parse(ca().validTo) - 30 * 86_400_000
    expect((await make(admin())).info.expires_at).toBe(new Date(ca().validTo).toISOString())
  })

  it("the list: one's own; the admin sees and makes everyone's", async () => {
    const mine = await make(session(ANN)), hers = await make(admin(), 'tablet', ' Bob@X.test '), own = await make(admin(), 'pc')
    expect(hers.info.owner).toBe(BOB)
    expect(own.info.owner).toBe('admin')
    expect(await core.call('certificates.list', { proof: session(ANN) })).toEqual([mine.info])
    expect(await core.call('certificates.list', { proof: session(BOB) })).toEqual([hers.info])
    expect(await core.call('certificates.list', { proof: session(BOSS, 'admin') })).toEqual([mine.info, hers.info, own.info])
  })

  it('revoking: the owner or the admin, once; it stays in the list', async () => {
    const a = await make(session(ANN)), b = await make(session(ANN), 'laptop')
    expect(await core.call('certificates.revoke', { proof: session(BOB), id: a.info.id })).toBeNull()
    expect(await core.call('certificates.revoke', { proof: session(ANN), id: 'nope' })).toBeNull()
    expect(await core.call('certificates.revoke', { proof: session(ANN), id: a.info.id })).toEqual({ ...a.info, revoked_at: new Date(T).toISOString() })
    now += 5000
    expect((await core.call('certificates.revoke', { proof: admin(), id: a.info.id }))!.revoked_at).toBe(new Date(T).toISOString())
    expect((await core.call('certificates.revoke', { proof: admin(), id: b.info.id }))!.revoked_at).toBe(new Date(T + 5000).toISOString())
    expect((await core.call('certificates.list', { proof: session(ANN) })).map(c => c.id)).toEqual([a.info.id, b.info.id])
  })

  it('a user has at most 20 that count; the oldest revoked ones leave the list', async () => {
    const first = (await make(session(ANN))).info
    const { ca } = JSON.parse(fs.readFileSync(at(), 'utf8'))
    const some = (n: number, o: Partial<CertificateInfo>) => Array.from({ length: n }, (_, i) => ({ ...first, id: `${o.revoked_at ? 'r' : 'v'}${i}`, ...o, ...(o.revoked_at ? { revoked_at: new Date(T + i * 1000).toISOString() } : {}) }))
    fs.writeFileSync(at(), JSON.stringify({ ca, certificates: [...some(MAX_CERTIFICATES, {}), ...some(20, { revoked_at: 'x' })] }))
    expect(await core.call('certificates.make', { proof: session(ANN), name: 'one more' })).toMatchObject({ status: 409 })
    await make(session(BOB))
    now += 60_000
    await core.call('certificates.revoke', { proof: session(ANN), id: 'v0' })
    const ids = (await core.call('certificates.list', { proof: session(ANN) })).map(c => c.id)
    expect(ids).toHaveLength(MAX_CERTIFICATES - 1 + 20)
    expect(ids).toContain('v0')
    expect(ids).not.toContain('r0')
    await make(session(ANN), 'one more')
  })

  it('not for whoever has only a token, nor for another user, nor for one who may not sign in', async () => {
    const all = (await core.call('tokens.create', { proof: session(ANN), name: 'all', expiresIn: '90d', sandbox: null })).token
    const one = (await core.call('tokens.create', { proof: session(ANN), name: 'one', expiresIn: '90d', sandbox: 'p9m-a' })).token
    const mine = await make(session(ANN))
    const [whole, limited] = [all, one].map(t => proofOf({ authorization: `Bearer ${t}` }))
    await expect(make(whole)).rejects.toThrow(ProofRefused)
    await expect(make(limited)).rejects.toThrow(ProofRefused)
    await expect(core.call('certificates.list', { proof: limited })).rejects.toThrow(ProofRefused)
    await expect(core.call('certificates.revoke', { proof: limited, id: mine.info.id })).rejects.toThrow(ProofRefused)
    await expect(make(session(ANN), 'phone', BOB)).rejects.toThrow(ProofRefused)
    for (const owner of ['eve@evil.test', 'root', '@x.test ']) await expect(make(admin(), 'phone', owner), owner).rejects.toThrow(/owner/)
    for (const name of ['', '  ', 'a\nb', 'a\u202eb', 'x'.repeat(41)]) await expect(make(session(ANN), name), JSON.stringify(name)).rejects.toThrow(/name must be/)
    const old = session(ANN)
    now += 1000
    await core.call('signOutAll', { proof: admin() })
    await expect(make(old)).rejects.toThrow(/signed out/)
  })

  it('one revoked while another is being made stays revoked', async () => {
    const lost = await make(session(ANN))
    const making = make(session(BOB), 'pc')
    await new Promise(r => setImmediate(r)) // its keys are being made
    await core.call('certificates.revoke', { proof: admin(), id: lost.info.id })
    const other = await making
    const all = await core.call('certificates.list', { proof: admin() })
    expect(all.map(c => [c.id, c.revoked_at !== null])).toEqual([[lost.info.id, true], [other.info.id, false]])
  })

  it('the file holds the CA and the list, for its own user only, and neither the key nor the password of a certificate', async () => {
    const m = await make(session(ANN))
    expect(fs.statSync(at()).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    const text = fs.readFileSync(at(), 'utf8')
    expect(text).not.toContain(m.password)
    expect(text.match(/PRIVATE KEY/g)).toHaveLength(2) // the CA's: its first line and its last
    expect(Object.keys(JSON.parse(text).certificates[0]).sort()).toEqual(['created_at', 'expires_at', 'id', 'name', 'owner', 'revoked_at'])
  })

  it('a file that is there and unreadable stops the start, and is never written over; its text is not in the error', async () => {
    const good = JSON.stringify({ ca: { cert: 'c', key: 'SECRET' }, certificates: [] })
    for (const bad of ['', '{"ca":{"key":"SECRET"', '[]', 'null', JSON.stringify({ ca: null, certificates: [] }), good.replace('[]', '[{"id":"SECRET"}]')]) {
      fs.writeFileSync(at(), bad)
      let said = ''
      try { start() } catch (err) { said = String(err) }
      expect(said, bad).toContain('certificates.json cannot be read')
      expect(said).not.toContain('SECRET')
      await expect(make(admin())).rejects.toThrow('cannot be read')
      expect(fs.readFileSync(at(), 'utf8')).toBe(bad)
    }
    fs.writeFileSync(at(), good)
    expect(() => start()).not.toThrow()
  })
})
