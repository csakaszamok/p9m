import { describe, it, expect, beforeEach, vi } from 'vitest'
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import forge from 'node-forge'
import { createLoginCore } from '../../../services/login/core'
import { certificateSettings, countingCertificate, MAX_CERTIFICATES, requireCertificates, type CertificateInfo, type MadeCertificate } from '../../../services/login/certificates'
import { CallRefused, ProofRefused } from '../../../services/login/ops'
import { verifyPass } from '../../../services/login/seal'
import { newBox } from '../../../services/login/box'
import { createHubSession, createSession } from '../../../services/session'

// RSA keys are made here, slowly on a busy machine
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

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
/** As Traefik passes it on */
const der = (m: MadeCertificate) => new X509Certificate(m.pem).raw.toString('base64')
const ca = () => new X509Certificate(JSON.parse(fs.readFileSync(at(), 'utf8')).ca.cert)

describe('client certificates', () => {
  it("one's own: made by our CA for a year, with its key, and without the CA in the file", async () => {
    const m = await make(session(ANN), '  Ann’s phone ')
    expect(m.info).toEqual({ id: expect.stringMatching(/^[4-7][0-9a-f]{31}$/), owner: ANN, name: 'Ann’s phone', sandbox: null, program: false, created_at: new Date(T).toISOString(), expires_at: new Date(T + 365 * 86_400_000).toISOString(), revoked_at: null })
    expect(m.password).toMatch(/^([a-z2-9]{4}-){3}[a-z2-9]{4}$/)
    const { certs, key } = opened(m)
    expect(certs).toHaveLength(1)
    const [c] = certs
    expect(c.checkPrivateKey(key)).toBe(true)
    // For a program: the same two in one text file, the key without a password
    expect(new X509Certificate(m.pem).raw.equals(c.raw)).toBe(true)
    expect(createPrivateKey(m.pem).equals(key)).toBe(true)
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
    expect(Object.keys(JSON.parse(text).certificates[0]).sort()).toEqual(['created_at', 'expires_at', 'id', 'name', 'owner', 'program', 'revoked_at', 'sandbox'])
  })

  it('a file that is there and unreadable stops the start, and is never written over; its text is not in the error', async () => {
    const good = JSON.stringify({ ca: { cert: 'c', key: 'SECRET' }, certificates: [] }), proof = admin()
    for (const bad of ['', '{"ca":{"key":"SECRET"', '[]', 'null', JSON.stringify({ ca: null, certificates: [] }), good.replace('[]', '[{"id":"SECRET"}]')]) {
      fs.writeFileSync(at(), bad)
      let said = ''
      try { start() } catch (err) { said = String(err) }
      expect(() => admin()).toThrow('cannot be read')
      expect(said, bad).toContain('certificates.json cannot be read')
      expect(said).not.toContain('SECRET')
      await expect(make(proof)).rejects.toThrow('cannot be read')
      expect(fs.readFileSync(at(), 'utf8')).toBe(bad)
    }
    fs.writeFileSync(at(), good)
    expect(() => start()).not.toThrow()
  })

  it('the file is read once, not at every check; what is written to it counts at the next one, whoever wrote it', async () => {
    const m = await make(session(ANN)), sent = der(m)
    const reads = vi.spyOn(fs, 'readFileSync')
    const timesRead = () => reads.mock.calls.filter(([f]) => f === at()).length
    try {
      const counts = () => countingCertificate(sent, new Date(now), env)?.owner ?? null
      expect(counts()).toBe(ANN)
      const before = timesRead()
      for (let i = 0; i < 20; i++) { expect(counts()).toBe(ANN); certificateSettings(env) }
      expect(timesRead()).toBe(before)

      // Over while it is in memory
      expect(countingCertificate(sent, new Date(Date.parse(m.info.expires_at)), env)).toBeNull()
      const text = fs.readFileSync(at(), 'utf8')
      await core.call('certificates.revoke', { proof: session(ANN), id: m.info.id })
      expect(counts()).toBeNull()
      // Another file in its place: a backup put back
      fs.writeFileSync(`${at()}.new`, text); fs.renameSync(`${at()}.new`, at())
      expect(counts()).toBe(ANN)
      requireCertificates('required', env)
      expect(certificateSettings(env).required).toBe(true)
      requireCertificates('off', env)
      expect(certificateSettings(env).required).toBe(false)
      // One that cannot be read: nothing of before counts on
      fs.writeFileSync(at(), '{')
      expect(counts).toThrow('cannot be read')
      expect(counts).toThrow('cannot be read')
      fs.rmSync(at())
      expect(counts()).toBeNull()
    } finally { reads.mockRestore() }
  })

  it('a write that fails changes nothing: what is on the disk counts', async () => {
    const m = await make(session(ANN)), sent = der(m)
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full') })
    try { expect(() => requireCertificates('required', env)).toThrow('disk full') } finally { rename.mockRestore() }
    expect(certificateSettings(env).required).toBe(false)
    expect(countingCertificate(sent, new Date(now), env)?.id).toBe(m.info.id)
  })
})

describe('what p9m-gateway may ask', () => {
  it('whether a certificate counts, whatever it opens, and nothing of whose it is', async () => {
    const counts = (certificate: string) => core.forGateway.call('counts', { certificate })
    const own = await make(session(ANN))
    const forOne = async (program: boolean) => {
      const r = await core.call('certificates.make', { proof: admin(), name: 'one', owner: ANN, sandbox: 'p9m-shop', ...(program ? { program } : {}) })
      if ('error' in r) throw new Error(r.error)
      return r
    }
    const program = await forOne(true), apps = await forOne(false)
    for (const m of [own, program, apps]) expect(await counts(der(m))).toBe(true)
    // The CA's own is on no list
    for (const bad of ['', 'rubbish', Buffer.from('rubbish').toString('base64'), ca().raw.toString('base64')]) expect(await counts(bad)).toBe(false)
    await core.call('certificates.revoke', { proof: session(ANN), id: own.info.id })
    expect(await counts(der(own))).toBe(false)
    expect(await counts(der(program))).toBe(true)
    // Its owner may not sign in here any more: what it opened ends too
    env.OIDC_ALLOWED_DOMAINS = 'other.test'
    for (const m of [program, apps]) expect(await counts(der(m))).toBe(false)
    env.OIDC_ALLOWED_DOMAINS = 'x.test'
    expect(await counts(der(program))).toBe(true)
    now = Date.parse(program.info.expires_at)
    for (const m of [program, apps]) expect(await counts(der(m))).toBe(false)
  })
  it("for a sandbox's Docker: whose certificate it is, signed, to the gateway's own key alone; one for a sandbox's apps opens none", async () => {
    const { to } = newBox()
    const pass = async (m: Parameters<typeof der>[0]) => {
      const text = await core.forGateway.call('pass', { certificate: der(m), to })
      return text === null ? null : verifyPass(text, createPublicKey(core.publicPem), now)
    }
    const forOne = async (program: boolean) => {
      const r = await core.call('certificates.make', { proof: admin(), name: 'one', owner: ANN, sandbox: 'p9m-shop', ...(program ? { program } : {}) })
      if ('error' in r) throw new Error(r.error)
      return r
    }
    const own = await make(session(ANN)), boss = await make(admin()), program = await forOne(true)
    expect(await pass(own)).toEqual({ to, sub: ANN, role: 'user' })
    expect(await pass(boss)).toEqual({ to, sub: 'admin', role: 'admin' })
    expect(await pass(program)).toEqual({ to, sub: ANN, role: 'user', program: 'p9m-shop' })
    env.OIDC_ALLOWED_DOMAINS = 'other.test'
    expect([await pass(own), await pass(program), await pass(boss) === null]).toEqual([null, null, false])
    env.OIDC_ALLOWED_DOMAINS = 'x.test'
    expect(await pass(await forOne(false))).toBeNull()
    await core.call('certificates.revoke', { proof: session(ANN), id: own.info.id })
    expect(await pass(own)).toBeNull()
    now = Date.parse(boss.info.expires_at)
    expect(await pass(boss)).toBeNull()
    expect(await core.forGateway.call('pass', { certificate: 'rubbish', to })).toBeNull()
  })
})

describe('invitations at p9m-invite, while nobody gets in without a certificate', () => {
  // The admin scripts' proof: in strict a sign-in needs a certificate too
  const invite = async (proof = core.scriptProof(), more: { name: string; owner?: string; sandbox?: string } = { name: 'phone', owner: ANN }) => { const r = await core.call('invitations.make', { proof, ...more }); if ('error' in r) throw new Error(r.error); return r }
  const strict = (on: boolean) => requireCertificates(on ? 'strict' : 'required', env)
  const kept = () => JSON.parse(fs.readFileSync(at(), 'utf8'))

  it('open only in strict, and only while an invitation is', async () => {
    const door = () => core.invites.call('open', {})
    expect(await door()).toBe(false)
    const { code } = await invite()
    expect(await door()).toBe(false)
    strict(true)
    expect([await door(), await core.call('certificates.check', {})]).toMatchObject([true, { strict: true, inviting: true, uses: 0 }])
    now += 25 * 3_600_000
    expect([await door(), await core.invites.call('look', { code }), await core.invites.call('use', { code, address: '203.0.113.9' })]).toEqual([false, null, null])
    const { info } = await invite()
    expect(await door()).toBe(true)
    await core.call('invitations.cancel', { proof: core.scriptProof(), id: info.id })
    expect([await door(), await core.call('certificates.check', {})]).toMatchObject([false, { inviting: false }])
  })
  it('in strict no link is made that would lead nowhere: p9m-invite has to be there', async () => {
    await make(admin())
    strict(true)
    const r = () => core.call('invitations.make', { proof: core.scriptProof(), name: 'phone' })
    expect(await r()).toMatchObject({ status: 409, error: expect.stringContaining('docker-compose.yml') })
    await core.invites.call('open', {})
    expect(await r()).toHaveProperty('code')
    now += 10_001
    expect(await r()).toMatchObject({ status: 409 })
    strict(false)
    expect(await r()).toHaveProperty('code')
  })
  it('it gives what the page needs, once, and it is written down for the audit log in the same step', async () => {
    const { code, info } = await invite()
    await core.invites.call('open', {})
    strict(true)
    expect(await core.invites.call('look', { code })).toEqual({ owner: ANN, name: 'phone', sandbox: null, program: false, expires_at: info.expires_at, opens: 'https://sbx.x.test' })
    const [one, two] = await Promise.all([1, 2].map(() => core.invites.call('use', { code, address: '203.0.113.9' })))
    if (!one || 'error' in one) throw new Error('nothing given')
    expect(two).toBeNull()
    expect(Object.keys(one).sort()).toEqual(['file', 'name', 'opens', 'owner', 'password', 'pem', 'program', 'sandbox'])
    const made = new X509Certificate(one.pem)
    expect(kept().uses).toEqual([{ id: made.serialNumber.toLowerCase(), owner: ANN, name: 'phone', sandbox: null, program: false, expires_at: expect.any(String), address: '203.0.113.9', at: new Date(T).toISOString() }])
    expect(await core.call('certificates.check', {})).toMatchObject({ inviting: false, uses: 1 })
    // Over a restart too, until the web has written it down
    core = start()
    const uses = await core.call('invitations.uses', {})
    expect(uses).toEqual(kept().uses)
    await core.call('invitations.reported', { ids: ['0'.repeat(32)] })
    expect(await core.call('invitations.uses', {})).toHaveLength(1)
    await core.call('invitations.reported', { ids: uses.map(u => u.id) })
    expect([await core.call('invitations.uses', {}), kept().uses, kept().certificates.length]).toEqual([[], [], 1])
  })
  it("the console's own use is not written down, and a file from before has none", async () => {
    const { code } = await invite()
    await core.call('invitations.use', { code })
    expect(kept().uses).toEqual([])
    const { uses: _, ...old } = kept()
    fs.writeFileSync(at(), JSON.stringify(old))
    core = start()
    expect(await core.call('invitations.uses', {})).toEqual([])
    fs.writeFileSync(at(), JSON.stringify({ ...old, uses: [{ id: 'x' }] }))
    expect(start).toThrow('cannot be read')
  })
  it("an app's guest is not sent to the console", async () => {
    const { code } = await invite(core.scriptProof(), { name: 'customer', owner: ANN, sandbox: 'p9m-shop' })
    expect(await core.invites.call('look', { code })).toMatchObject({ sandbox: 'p9m-shop', opens: null })
  })
})

describe("a project's folder at p9m-invite", () => {
  const AT = '203.0.113.9'
  const command = (o: { proof?: string; sandbox?: string; docker?: boolean; owner?: string } = {}) => core.call('projects.make', { proof: core.scriptProof(), sandbox: 'p9m-shop', docker: true, owner: ANN, ...o })
  const mine = (o: { proof: string; owner?: string }) => core.call('projects.make', { sandbox: 'p9m-shop', docker: true, ...o })
  const code = async () => { const r = await command(); if ('error' in r) throw new Error(r.error); return r.code }
  const take = (c: string) => core.invites.call('project', { code: c, address: AT })
  const kept = () => JSON.parse(fs.readFileSync(at(), 'utf8'))
  const tokens = () => core.call('tokens.list', { proof: core.scriptProof() })
  let pc: MadeCertificate
  beforeEach(async () => { env.USER_HOST = 'sbx.x.test'; pc = await make(admin(), 'pc'); requireCertificates('strict', env); await core.invites.call('open', {}) })

  it('a token and a certificate, both of the owner and for that sandbox alone, once, and written down', async () => {
    const before = await core.invites.call('open', {}), c = await code()
    expect([before, await core.invites.call('open', {}), (await tokens()).length, kept().certificates.length]).toEqual([false, true, 0, 1])
    expect(await core.call('certificates.check', {})).toMatchObject({ inviting: true })
    const [one, two] = await Promise.all([take(c), take(c)])
    if (!one || 'error' in one) throw new Error('nothing given')
    expect(two).toBeNull()
    expect(one).toMatchObject({ sandbox: 'p9m-shop', name: `project ${new Date(T).toISOString().slice(0, 10)}`, url: 'https://sbx.x.test', registry: expect.stringMatching(/^registry[.]/), short: 'shop', docker: `shop-docker-tcp.${env.HOST_DOMAIN}:443` })
    const [token] = await tokens()
    expect(token).toMatchObject({ owner: ANN, sandbox: 'p9m-shop', name: one.name })
    const certificate = new X509Certificate(one.pem).serialNumber.toLowerCase()
    expect(kept().certificates.at(-1)).toMatchObject({ id: certificate, owner: ANN, sandbox: 'p9m-shop', program: true, name: one.name })
    expect(await core.call('invitations.uses', {})).toMatchObject([{ id: certificate, address: AT, token: { id: token.id, expires_at: token.expires_at } }])
    // They open it together
    const certificate64 = new X509Certificate(one.pem).raw.toString('base64')
    expect(core.proveNow({ authorization: `Bearer ${one.token}`, certificate: certificate64 })).toMatchObject({ signedIn: true, principal: { sub: ANN, sandbox: 'p9m-shop' } })
    expect(core.proveNow({ authorization: `Bearer ${one.token}`, certificate: der(pc) })).toMatchObject({ signedIn: false })
    expect(await core.invites.call('open', {})).toBe(false)
  })
  it("its Docker's address: under APPS_DOMAIN and with the name that addresses have, whatever the prefix; none without one", async () => {
    env.APPS_DOMAIN = 'apps.test'; env.HTTPS_PORT = '8443'
    vi.stubEnv('SANDBOX_PREFIX', 'box')
    try {
      const given = async (docker: boolean) => { const r = await command({ sandbox: 'box-shop', docker }); return 'error' in r ? r : take(r.code) }
      expect(await given(true)).toMatchObject({ sandbox: 'box-shop', short: 'shop', docker: 'shop-docker-tcp.apps.test:8443' })
      expect(await given(false)).toMatchObject({ sandbox: 'box-shop', short: 'shop', docker: null })
    } finally { vi.unstubAllEnvs() }
  })
  it('over after 5 minutes, when everyone is signed out, when the mode is off, when its sandbox is deleted, and with its user off the lists', async () => {
    const late = await code()
    now += 5 * 60_000
    expect(await take(late)).toBeNull()
    await core.invites.call('open', {})
    const out = await code()
    await core.call('signOutAll', { proof: core.scriptProof() })
    expect(await take(out)).toBeNull()
    const off = await code()
    requireCertificates('required', env)
    expect([await core.invites.call('open', {}), await take(off)]).toEqual([false, null])
    expect(await command()).toMatchObject({ status: 409, error: expect.stringContaining('client certificate') })
    requireCertificates('strict', env)
    await core.invites.call('open', {})
    const deleted = await code()
    await core.call('tokens.forget', { sandbox: 'p9m-other' })
    expect(await core.invites.call('open', {})).toBe(true)
    await core.call('tokens.forget', { sandbox: 'p9m-shop' })
    expect([await core.invites.call('open', {}), await take(deleted)]).toEqual([false, null])
    // Deleted while its certificate is being made: that one counts no more either
    const [given] = await Promise.all([take(await code()), core.call('tokens.forget', { sandbox: 'p9m-shop' })])
    if (!given || 'error' in given) throw new Error('nothing given')
    expect(kept().certificates.at(-1)).toMatchObject({ sandbox: 'p9m-shop', revoked_at: new Date(now).toISOString() })
    const had = (await tokens()).length
    const gone = await code()
    env.OIDC_ALLOWED_EMAILS = 'someone.else@x.test'; env.OIDC_ALLOWED_DOMAINS = ''
    expect(await take(gone)).toBeNull()
    expect([(await tokens()).length, kept().certificates.length]).toEqual([had, 2])
  })
  it('a sandbox that runs no Docker: no address of one', async () => {
    const r = await command({ docker: false })
    if ('error' in r) throw new Error(r.error)
    expect(await take(r.code)).toMatchObject({ sandbox: 'p9m-shop', docker: null })
  })
  it('no token stays of one that got no certificate', async () => {
    const c = await code()
    const s = kept()
    fs.writeFileSync(at(), JSON.stringify({ ...s, certificates: Array.from({ length: 20 }, (_, i) => ({ ...s.certificates[0], id: String(i).padStart(32, '0'), owner: ANN })) }))
    expect(await take(c)).toMatchObject({ status: 409 })
    expect(await command()).toMatchObject({ status: 409, error: expect.stringContaining('20 certificates') })
    expect([await tokens(), await core.call('invitations.uses', {})]).toEqual([[], []])
  })
  it('not without p9m-invite, not with a token, not for another user; and no other code is one', async () => {
    requireCertificates('off', env)
    const { token } = await core.call('tokens.create', { proof: session(ANN), name: 'laptop', expiresIn: '90d', sandbox: null })
    const byToken = proofOf({ authorization: `Bearer ${token}` }), ann = session(ANN)
    requireCertificates('strict', env)
    await expect(mine({ proof: byToken })).rejects.toThrow(ProofRefused)
    await expect(mine({ proof: ann, owner: BOB })).rejects.toThrow(ProofRefused)
    expect(await mine({ proof: ann })).toHaveProperty('code')
    const { code: grant } = (await core.call('grant.make', { proof: ann, for: { kind: 'sandbox', sandbox: 'p9m-shop' } }))!
    expect(await take(grant)).toBeNull()
    expect(await core.call('grant.use', { code: await code() })).toEqual({ ok: false })
    now += 10_001
    expect(await command()).toMatchObject({ status: 409, error: expect.stringContaining('docker-compose.yml') })
  })
})

describe('invitations', () => {
  const HOUR = 3600_000
  const invite = async (proof: string, owner?: string, name = 'phone') => {
    const r = await core.call('invitations.make', { proof, name, ...(owner !== undefined ? { owner } : {}) })
    if ('error' in r) throw new Error(r.error)
    return r
  }
  const use = async (code: string) => {
    const r = await core.call('invitations.use', { code })
    if (r && 'error' in r) throw new Error(r.error)
    return r
  }

  it('gives one certificate, once, also after a restart; the file on the disk has no code in it', async () => {
    const { info, code } = await invite(admin(), ' Ann@X.test ', ' phone ')
    expect(info).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), owner: ANN, name: 'phone', sandbox: null, program: false, created_at: new Date(T).toISOString(), expires_at: new Date(T + 24 * HOUR).toISOString() })
    expect(fs.readFileSync(at(), 'utf8')).not.toContain(code)
    core = start()
    now += 23 * HOUR
    expect(await core.call('invitations.look', { code })).toEqual({ owner: ANN, name: 'phone', sandbox: null, program: false, expires_at: info.expires_at })
    expect(await core.call('invitations.list', { proof: session(ANN) })).toEqual([info])
    const got = await Promise.all([use(code), use(code)])
    expect(got.filter(Boolean)).toHaveLength(1)
    const m = got.find(Boolean)!
    expect(m.info).toMatchObject({ owner: ANN, name: 'phone', created_at: new Date(now).toISOString() })
    expect(opened(m).certs[0].verify(ca().publicKey)).toBe(true)
    expect(await core.call('certificates.list', { proof: session(ANN) })).toEqual([m.info])
    core = start()
    expect([await use(code), await core.call('invitations.look', { code }), await core.call('invitations.list', { proof: admin() })]).toEqual([null, null, []])
  })

  it('works for 24 hours, and not when the clock was set back', async () => {
    const { info, code } = await invite(session(ANN))
    for (const t of [T + 24 * HOUR, T - 1]) {
      now = t
      expect([await use(code), await core.call('invitations.look', { code }), await core.call('invitations.list', { proof: admin() }), await core.call('invitations.cancel', { proof: admin(), id: info.id })]).toEqual([null, null, [], null])
    }
    now = T + 24 * HOUR - 1
    expect(await use(code)).not.toBeNull()
  })

  it("cancelled: gives nothing, also while the certificate is being made; only by its user or the admin", async () => {
    const { info, code } = await invite(session(ANN))
    expect(await core.call('invitations.cancel', { proof: session(BOB), id: info.id })).toBeNull()
    const making = use(code)
    expect(await core.call('invitations.cancel', { proof: admin(), id: info.id })).toEqual(info)
    expect(await making).toBeNull()
    expect(await core.call('certificates.list', { proof: admin() })).toEqual([])
  })

  it('gives nothing to a user who may not sign in any more, and nothing for a wrong code', async () => {
    const { code } = await invite(admin(), ANN)
    env.OIDC_ALLOWED_DOMAINS = 'other.test'
    expect([await core.call('invitations.look', { code }), await use(code)]).toEqual([null, null])
    env.OIDC_ALLOWED_DOMAINS = 'x.test'
    expect(await use(code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A'))).toBeNull()
    expect(await use(code)).not.toBeNull()
  })

  it('counts among the 20 of its user, and is refused at 20 when it is used', async () => {
    const { code } = await invite(session(ANN))
    const first = (await make(session(ANN))).info
    const s = JSON.parse(fs.readFileSync(at(), 'utf8'))
    const fill = (n: number) => fs.writeFileSync(at(), JSON.stringify({ ...s, certificates: Array.from({ length: n }, (_, i) => ({ ...first, id: `v${i}` })) }))
    fill(MAX_CERTIFICATES - 1)
    expect(await core.call('invitations.make', { proof: session(ANN), name: 'x' })).toMatchObject({ status: 409 })
    fill(MAX_CERTIFICATES)
    expect(await core.call('invitations.use', { code })).toMatchObject({ status: 409 })
    // Refused, it is not used up
    fill(1)
    expect(await use(code)).not.toBeNull()
  })

  it('not with a token, for another user, for one who may not sign in, or without HTTPS', async () => {
    const all = (await core.call('tokens.create', { proof: session(ANN), name: 'all', expiresIn: '90d', sandbox: null })).token
    const token = proofOf({ authorization: `Bearer ${all}` })
    const mine = await invite(session(ANN))
    await expect(invite(token)).rejects.toThrow(ProofRefused)
    await expect(core.call('invitations.cancel', { proof: token, id: mine.info.id })).rejects.toThrow(ProofRefused)
    await expect(invite(session(ANN), BOB)).rejects.toThrow(ProofRefused)
    await expect(invite(admin(), 'eve@evil.test')).rejects.toThrow(/owner/)
    env.PUBLIC_URL = 'http://p9m.x.test'
    await expect(invite(admin())).rejects.toThrow(/HTTPS/)
  })
})

describe('the switch: the console asks for one', () => {
  /** As Traefik passes it on */
  const shown = (m: MadeCertificate) => opened(m).certs[0].raw.toString('base64')
  const cookie = (sub: string, role: 'user' | 'admin' = 'user') => createSession(sub, role, now, env)
  const turn = (proof: string, on: boolean, certificate?: string) => core.call('certificates.require', { proof, on, ...(certificate ? { certificate } : {}) })
  const isIn = (sub: string, certificate?: string) => core.proveNow({ session: cookie(sub), ...(certificate !== undefined ? { certificate } : {}) }).signedIn
  let boss: MadeCertificate, ann: MadeCertificate
  beforeEach(async () => {
    boss = await make(session(BOSS, 'admin')); ann = await make(session(ANN))
  })
  const on = async () => expect(await turn(session(BOSS, 'admin'), true, shown(boss))).toEqual({ ok: true })

  it('goes on only from the session of an admin who shows a valid certificate of their own', async () => {
    const boss2 = session(BOSS, 'admin')
    for (const c of [undefined, 'x', shown(ann)]) expect(await turn(boss2, true, c), c).toEqual({ ok: false, why: 'certificate' })
    await expect(turn(session(ANN), true, shown(ann))).rejects.toThrow(ProofRefused)
    await expect(turn(session(ANN), false, shown(ann))).rejects.toThrow(ProofRefused)
    // ADMIN_TOKEN's own admin has no browser that shows one
    const root = await make(admin())
    expect(await turn(admin(), true, shown(root))).toEqual({ ok: false, why: 'certificate' })
    expect(await core.call('certificates.check', {})).toMatchObject({ required: false, owner: null })
    expect(isIn(ANN)).toBe(true)
    await on()
    expect(await core.call('certificates.check', { certificate: shown(ann) })).toEqual({ required: true, strict: false, marked: false, ca: JSON.parse(fs.readFileSync(at(), 'utf8')).ca.cert, owner: ANN, sandbox: null, program: false, name: expect.any(String), expires_at: expect.any(String), inviting: false, uses: 0 })
    // The way back in: the admin's proof alone (scripts/certificates.mjs)
    expect(await turn(core.scriptProof(), false)).toEqual({ ok: true })
    expect(isIn(ANN)).toBe(true)
  })

  it('does not go on where Purgatorium has no HTTPS address: nobody could get in', async () => {
    env.PUBLIC_URL = 'http://p9m.x.test'
    expect(await turn(session(BOSS, 'admin'), true, shown(boss))).toEqual({ ok: false, why: 'http' })
    delete env.PUBLIC_URL
    expect(await turn(session(BOSS, 'admin'), true, shown(boss))).toEqual({ ok: false, why: 'http' })
    expect(isIn(ANN)).toBe(true)
  })

  it('a session counts only with a valid certificate of the same user', async () => {
    await on()
    expect(isIn(ANN, shown(ann))).toBe(true)
    // A chain has the browser's own first
    expect(isIn(ANN, `${shown(ann)},${shown(boss)}`)).toBe(true)
    for (const [what, c] of Object.entries({ none: undefined, empty: '', "another user's": shown(boss), rubbish: 'AAAA', 'the CA itself': ca().raw.toString('base64'), 'its own second': `${shown(boss)},${shown(ann)}` })) expect(isIn(ANN, c), what).toBe(false)
    // Changed on the way: the signature no longer fits
    const raw = Buffer.from(shown(ann), 'base64'); raw[raw.length - 5] ^= 1
    expect(isIn(ANN, raw.toString('base64'))).toBe(false)
  })

  it("one for a sandbox's apps: says which, and stands for nobody, not its owner either", async () => {
    const one = async (proof: string, sandbox: string) => { const r = await core.call('certificates.make', { proof, name: 'customer', sandbox }); if ('error' in r) throw new Error(r.error); return r }
    const guest = await one(session(ANN), 'p9m-shop'), bosss = await one(session(BOSS, 'admin'), 'p9m-shop')
    expect(guest.info).toMatchObject({ owner: ANN, sandbox: 'p9m-shop' })
    expect(opened(guest).certs[0].subject).toContain('CN=p9m-shop')
    await expect(one(session(ANN), '../x')).rejects.toThrow()
    expect(await turn(session(BOSS, 'admin'), true, shown(bosss))).toEqual({ ok: false, why: 'certificate' })
    const { token } = await core.call('tokens.create', { proof: session(BOSS, 'admin'), name: 't', expiresIn: '90d', sandbox: null })
    await on()
    core = start()
    expect(await core.call('certificates.check', { certificate: shown(guest) })).toMatchObject({ required: true, owner: null, sandbox: 'p9m-shop', name: null, expires_at: null })
    expect(isIn(ANN, shown(guest))).toBe(false)
    for (const t of [token, 'admin-secret']) expect(core.proveNow({ authorization: `Bearer ${t}`, certificate: shown(bosss) }).signedIn).toBe(false)
    expect(core.proveNow({ authorization: `Bearer ${token}`, certificate: shown(boss) }).signedIn).toBe(true)
    // The link to one gives the same kind
    const i = await core.call('invitations.make', { proof: core.scriptProof(), name: 'customer', owner: ANN, sandbox: 'p9m-shop' })
    if ('error' in i) throw new Error(i.error)
    expect(await core.call('invitations.look', { code: i.code })).toMatchObject({ sandbox: 'p9m-shop' })
    expect(await core.call('invitations.use', { code: i.code })).toMatchObject({ info: { owner: ANN, sandbox: 'p9m-shop' } })
    await core.call('certificates.revoke', { proof: core.scriptProof(), id: guest.info.id })
    expect(await core.call('certificates.check', { certificate: shown(guest) })).toMatchObject({ owner: null, sandbox: null })
  })
  it("a removed sandbox takes the certificates for its apps along, and the open invitations to one; the rest stays", async () => {
    const one = async (sandbox: string) => { const r = await core.call('certificates.make', { proof: session(ANN), name: 'customer', sandbox }); if ('error' in r) throw new Error(r.error); return r }
    const ask = async (sandbox?: string) => { const r = await core.call('invitations.make', { proof: core.scriptProof(), name: 'customer', owner: ANN, ...(sandbox ? { sandbox } : {}) }); if ('error' in r) throw new Error(r.error); return r.code }
    const shop = await one('p9m-shop'), blog = await one('p9m-blog'), toShop = await ask('p9m-shop'), toBlog = await ask('p9m-blog'), toAll = await ask()
    await core.call('tokens.forget', { sandbox: 'p9m-shop' })
    core = start()
    expect(await core.call('certificates.check', { certificate: shown(shop) })).toMatchObject({ owner: null, sandbox: null })
    expect(await core.call('certificates.check', { certificate: shown(blog) })).toMatchObject({ sandbox: 'p9m-blog' })
    expect(await core.call('certificates.check', { certificate: shown(ann) })).toMatchObject({ owner: ANN })
    const listed = await core.call('certificates.list', { proof: session(ANN) })
    expect(listed.filter(c => c.revoked_at !== null).map(c => c.id)).toEqual([shop.info.id])
    expect([await core.call('invitations.look', { code: toShop }), await core.call('invitations.look', { code: toBlog }), await core.call('invitations.look', { code: toAll })])
      .toEqual([null, expect.objectContaining({ sandbox: 'p9m-blog' }), expect.objectContaining({ sandbox: null })])
    // With nothing of it, nothing is written
    const was = fs.readFileSync(at(), 'utf8')
    await core.call('tokens.forget', { sandbox: 'p9m-shop' })
    expect(fs.readFileSync(at(), 'utf8')).toBe(was)
    fs.rmSync(at())
    await core.call('tokens.forget', { sandbox: 'p9m-shop' })
    expect(fs.existsSync(at())).toBe(false)
  })
  it('a list from before there were such ones: all of them are for everything', async () => {
    const f = JSON.parse(fs.readFileSync(at(), 'utf8'))
    for (const c of f.certificates) { delete c.sandbox; delete c.program }
    fs.writeFileSync(at(), JSON.stringify(f))
    core = start()
    expect(await core.call('certificates.check', { certificate: shown(ann) })).toMatchObject({ owner: ANN, sandbox: null, program: false })
    // One for a program has to say of which sandbox
    for (const bad of [{ sandbox: 5 }, { program: true }, { program: 'yes', sandbox: 'p9m-shop' }]) {
      fs.writeFileSync(at(), JSON.stringify({ ...f, certificates: [{ ...f.certificates[0], ...bad }] }))
      expect(start, JSON.stringify(bad)).toThrow()
    }
  })

  describe('strict: nobody without one gets as far as Purgatorium', () => {
    const mark = () => path.join(env.LOGIN_DATA_DIR!, 'strict.json')
    const signedIn = () => proofOf({ session: createSession(BOSS, 'admin', now, env), certificate: shown(boss) })
    const strict = async () => expect(await core.call('certificates.require', { proof: signedIn(), on: true, strict: true, certificate: shown(boss) })).toEqual({ ok: true })
    const says = async (certificate?: string) => { const { required, strict, marked, ca, owner } = await core.call('certificates.check', certificate ? { certificate } : {}); return { required, strict, marked, ca: ca !== null, owner } }

    it('goes on as the switch does, and is the switch too; back to it, and off, as well', async () => {
      expect(await core.call('certificates.require', { proof: session(BOSS, 'admin'), on: true, strict: true, certificate: shown(ann) })).toEqual({ ok: false, why: 'certificate' })
      expect(fs.existsSync(mark())).toBe(false)
      await strict()
      expect(await says(shown(ann))).toEqual({ required: true, strict: true, marked: true, ca: true, owner: ANN })
      expect(isIn(ANN)).toBe(false)
      expect(isIn(ANN, shown(ann))).toBe(true)
      expect(await turn(signedIn(), true, shown(boss))).toEqual({ ok: true })
      expect(await says()).toMatchObject({ required: true, strict: false })
      await strict()
      // Whatever became of the admin's own certificate
      await core.call('certificates.revoke', { proof: core.scriptProof(), id: boss.info.id })
      now = Date.parse(boss.info.expires_at) + 1
      expect(await turn(core.scriptProof(), false)).toEqual({ ok: true })
      expect(await says()).toMatchObject({ required: false, strict: false, marked: true })
    })
    it('certificates.json lost, or from before: closed all the same, and off at the server alone opens it', async () => {
      const before = fs.readFileSync(at(), 'utf8')
      await strict()
      fs.writeFileSync(at(), before)
      expect(await says()).toMatchObject({ required: true, strict: true })
      fs.rmSync(at())
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        core = start()
        expect(error.mock.calls.flat().join()).toContain('certificates.json is lost')
      } finally { error.mockRestore() }
      expect(await says(shown(boss))).toEqual({ required: true, strict: true, marked: true, ca: false, owner: null })
      for (const c of [undefined, shown(boss)]) expect(isIn(BOSS, c)).toBe(false)
      expect(core.proveNow({ authorization: 'Bearer admin-secret', certificate: shown(boss) }).signedIn).toBe(false)
      expect(await core.call('certificates.own', {})).toBeNull()
      expect(await turn(core.scriptProof(), false)).toEqual({ ok: true })
      expect(fs.existsSync(at())).toBe(false)
      expect(await says()).toMatchObject({ required: false, strict: false, marked: true })
      core = start()
      expect(isIn(ANN)).toBe(true)
    })
    it('a first install has neither file: open; a mark that cannot be read counts as strict', async () => {
      fs.rmSync(at())
      core = start()
      expect(await says()).toEqual({ required: false, strict: false, marked: false, ca: false, owner: null })
      for (const bad of ['', '{', 'null', '{}', '{"strict":"no"}']) {
        fs.writeFileSync(mark(), bad)
        expect(await says(), bad).toMatchObject({ required: true, strict: true })
      }
      fs.rmSync(mark())
      fs.mkdirSync(mark())
      expect(await says()).toMatchObject({ required: true, strict: true })
    })
    it('ended half-way, it is the stricter of the two', async () => {
      const rename = fs.renameSync
      const failing = (name: string) => vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (String(b).endsWith(name)) throw new Error('disk full'); rename(a, b) })
      let broken = failing('certificates.json')
      try { expect(() => requireCertificates('strict', env)).toThrow('disk full') } finally { broken.mockRestore() }
      expect(await says()).toMatchObject({ required: true, strict: true })
      requireCertificates('strict', env)
      broken = failing('strict.json')
      try { expect(() => requireCertificates('off', env)).toThrow('disk full') } finally { broken.mockRestore() }
      expect(await says()).toMatchObject({ required: true, strict: true })
    })
    it("Purgatorium's own: of our CA, for a day, and counts nowhere", async () => {
      await strict()
      const own = (await core.call('certificates.own', {}))!, cert = new X509Certificate(own.cert)
      expect(cert.verify(ca().publicKey)).toBe(true)
      expect(cert.checkPrivateKey(createPrivateKey(own.key))).toBe(true)
      expect([own.expires_at, Date.parse(cert.validTo)]).toEqual([new Date(now + 86_400_000).toISOString(), now + 86_400_000])
      expect(await says(cert.raw.toString('base64'))).toMatchObject({ owner: null })
      expect(isIn(ANN, cert.raw.toString('base64'))).toBe(false)
      expect(await core.call('certificates.list', { proof: core.scriptProof() })).toHaveLength(2)
    })
  })

  it('of another CA with the same names and number: not ours', async () => {
    await on()
    const [real] = opened(ann).certs
    const keys = forge.pki.rsa.generateKeyPair(1024), fake = forge.pki.createCertificate(), like = forge.pki.certificateFromPem(real.toString())
    fake.publicKey = keys.publicKey; fake.serialNumber = like.serialNumber
    fake.validity.notBefore = like.validity.notBefore; fake.validity.notAfter = like.validity.notAfter
    fake.setSubject(like.subject.attributes); fake.setIssuer(like.issuer.attributes)
    fake.sign(keys.privateKey, forge.md.sha256.create())
    expect(isIn(ANN, new X509Certificate(forge.pki.certificateToPem(fake)).raw.toString('base64'))).toBe(false)
  })

  it('revoked: over at once; expired, or dropped from the list: too; a restart changes nothing', async () => {
    const second = await make(session(ANN), 'laptop')
    await on()
    core = start()
    expect([isIn(ANN), isIn(ANN, shown(ann)), isIn(ANN, shown(second))]).toEqual([false, true, true])
    await core.call('certificates.revoke', { proof: proofOf({ session: cookie(ANN), certificate: shown(second) }), id: ann.info.id })
    expect([isIn(ANN, shown(ann)), isIn(ANN, shown(second))]).toEqual([false, true])
    const s = JSON.parse(fs.readFileSync(at(), 'utf8'))
    expect(s.required).toBe(true)
    fs.writeFileSync(at(), JSON.stringify({ ...s, certificates: s.certificates.filter((c: CertificateInfo) => c.id !== second.info.id) }))
    expect(isIn(ANN, shown(second))).toBe(false)
    now = T + 366 * 86_400_000
    expect(isIn(BOSS, shown(boss))).toBe(false)
  })

  it("signing in: the admin's password needs the admin's, before it is looked at, at the Hub too", async () => {
    env.ADMIN_LOGIN = 'on'; env.ADMIN_USER = 'admin'; env.ADMIN_PASSWORD = 'right'
    const root = await make(admin())
    const signIn = (password: string, site: 'admin' | 'hub', certificate?: string) => core.call('adminSignIn', { user: 'admin', password, address: '1.2.3.4', site, ...(certificate ? { certificate } : {}) })
    await on()
    // The answer names whose came, and says nothing of the password
    for (const site of ['admin', 'hub'] as const) for (const password of ['right', 'wrong']) {
      expect(await signIn(password, site)).toEqual({ ok: false, why: 'certificate', of: null })
      expect(await signIn(password, site, shown(boss))).toEqual({ ok: false, why: 'certificate', of: BOSS })
    }
    expect(await signIn('right', 'admin', shown(root))).toMatchObject({ ok: true })
    expect(await signIn('right', 'hub', shown(root))).toMatchObject({ ok: true })
    const hub = () => createHubSession(ANN, null, now, env)
    expect(await core.call('hub.session', { cookie: hub(), certificate: shown(ann) })).toMatchObject({ sub: ANN })
    for (const c of [{}, { certificate: shown(boss) }]) expect(await core.call('hub.session', { cookie: hub(), ...c })).toBeNull()
  })

  it("a token counts only with its user's certificate, ADMIN_TOKEN with the admin's; the answer says when one is missing", async () => {
    const root = await make(admin()), of = (sandbox: string | null) => core.call('tokens.create', { proof: session(ANN), name: 't', expiresIn: '30d', sandbox })
    const { token } = await of(null), { token: limited } = await of('p9m-shop')
    const by = (t: string, more: object = {}) => core.proveNow({ authorization: `Bearer ${t}`, ...more })
    for (const t of ['admin-secret', token, limited]) expect(by(t).signedIn, 'before the switch').toBe(true)
    await on()
    expect(by('admin-secret', { certificate: shown(root) }).signedIn).toBe(true)
    for (const t of [token, limited]) expect(by(t, { certificate: shown(ann) }).signedIn).toBe(true)
    // The same words for a token that is not one: they tell nothing about it
    for (const t of ['admin-secret', token, limited, 'p9m_none']) for (const more of [{}, { certificate: 'x' }]) expect(by(t, more), t).toEqual({ signedIn: false, needs: 'certificate' })
    // Another user's came: that is said, and the same for a token that is not one
    for (const t of ['admin-secret', token, limited, 'p9m_none']) expect(by(t, { certificate: shown(boss) }), t).toEqual({ signedIn: false, needs: 'same user' })
    // It takes none away
    await expect(core.call('certificates.revoke', { proof: proofOf({ authorization: `Bearer ${token}`, certificate: shown(ann) }), id: ann.info.id })).rejects.toThrow(ProofRefused)
    await core.call('certificates.revoke', { proof: proofOf({ session: cookie(ANN), certificate: shown(ann) }), id: ann.info.id })
    expect(by(token, { certificate: shown(ann) }).signedIn).toBe(false)
  })

  it("one for a program in a sandbox: counts only beside its owner's token limited to that sandbox", async () => {
    const token = async (sub: string, sandbox: string | null) => (await core.call('tokens.create', { proof: session(sub, sub === BOSS ? 'admin' : 'user'), name: 't', expiresIn: '30d', sandbox })).token
    const one = async (more: object = {}) => { const r = await core.call('certificates.make', { proof: session(ANN), name: 'agent', sandbox: 'p9m-shop', program: true, ...more }); if ('error' in r) throw new Error(r.error); return r }
    const agent = await one(), second = await one(), guest = await one({ program: false })
    expect(agent.info).toMatchObject({ owner: ANN, sandbox: 'p9m-shop', program: true })
    await expect(core.call('certificates.make', { proof: session(ANN), name: 'agent', program: true })).rejects.toThrow(CallRefused)
    const its = await token(ANN, 'p9m-shop'), others = [await token(ANN, null), await token(ANN, 'p9m-blog'), await token(BOSS, 'p9m-shop'), 'admin-secret', 'p9m_none']
    const boss2 = session(BOSS, 'admin')
    await on()
    const by = (t: string, m: MadeCertificate, more: object = {}) => core.proveNow({ authorization: `Bearer ${t}`, certificate: shown(m), ...more })
    expect(by(its, agent)).toMatchObject({ signedIn: true, principal: { sub: ANN, sandbox: 'p9m-shop' } })
    // The same words for all of them, a token that is none too
    for (const t of others) expect(by(t, agent), t).toEqual({ signedIn: false, needs: 'same sandbox' })
    expect(by(its, guest)).toEqual({ signedIn: false, needs: 'certificate' })
    // It is nobody at the console and the Hub
    expect(isIn(ANN, shown(agent))).toBe(false)
    expect(await core.call('certificates.check', { certificate: shown(agent) })).toMatchObject({ owner: null, sandbox: 'p9m-shop', program: true, name: null })
    const bosss = await core.call('certificates.make', { proof: boss2, name: 'agent', sandbox: 'p9m-shop', program: true })
    if ('error' in bosss) throw new Error(bosss.error)
    env.ADMIN_LOGIN = 'on'; env.ADMIN_USER = 'admin'; env.ADMIN_PASSWORD = 'right'
    expect(await core.call('adminSignIn', { user: 'admin', password: 'right', address: '1.2.3.4', site: 'admin', certificate: shown(bosss) })).toMatchObject({ ok: false, why: 'certificate', of: null })
    // The link to one gives the same kind
    const i = await core.call('invitations.make', { proof: core.scriptProof(), name: 'agent', owner: ANN, sandbox: 'p9m-shop', program: true })
    if ('error' in i) throw new Error(i.error)
    expect(await core.call('invitations.look', { code: i.code })).toMatchObject({ sandbox: 'p9m-shop', program: true })
    expect(await core.call('invitations.use', { code: i.code })).toMatchObject({ info: { owner: ANN, sandbox: 'p9m-shop', program: true } })
    // Revoked, or its sandbox removed: at once
    await core.call('certificates.revoke', { proof: core.scriptProof(), id: agent.info.id })
    expect(by(its, agent)).toEqual({ signedIn: false, needs: 'certificate' })
    expect(by(its, second).signedIn).toBe(true)
    await core.call('tokens.forget', { sandbox: 'p9m-shop' })
    expect(await core.call('certificates.check', { certificate: shown(second) })).toMatchObject({ sandbox: null, program: false })
  })

  it('inside a sandbox its own token needs none, and no other does without one; bare asks for none', async () => {
    const of = (sandbox: string | null) => core.call('tokens.create', { proof: session(ANN), name: 't', expiresIn: '30d', sandbox })
    const { token } = await of(null), { token: limited } = await of('p9m-shop')
    await on()
    const by = (t: string, more: object) => core.proveNow({ authorization: `Bearer ${t}`, ...more })
    expect(by(limited, { from: 'p9m-shop' })).toMatchObject({ signedIn: true, principal: { sandbox: 'p9m-shop' } })
    expect(by(limited, { from: 'p9m-other' })).toEqual({ signedIn: false, needs: 'certificate' })
    for (const t of [token, 'admin-secret']) expect(by(t, { from: 'p9m-shop' })).toEqual({ signedIn: false, needs: 'certificate' })
    // There a certificate would not help it
    expect(by('p9m_none', { from: 'p9m-shop' })).toEqual({ signedIn: false })
    for (const t of [token, limited, 'admin-secret']) expect(by(t, { bare: true }).signedIn).toBe(true)
    expect(by('p9m_none', { bare: true })).toEqual({ signedIn: false })
    // Neither lets a session in
    expect(core.proveNow({ session: cookie(ANN), from: 'p9m-shop', bare: true })).toEqual({ signedIn: false })
  })

  it("for somebody who may only use the Hub, while there is one", async () => {
    env.HUB_ALLOWED_EMAILS = 'guest@customer.test'
    await expect(make(admin(), 'phone', 'guest@customer.test')).rejects.toThrow('nobody who may sign in')
    env.HUB_ENABLED = 'true'
    expect((await make(admin(), 'phone', 'guest@customer.test')).info.owner).toBe('guest@customer.test')
    await expect(make(admin(), 'phone', 'stranger@customer.test')).rejects.toThrow('nobody who may sign in')
  })

  it('a switch that is no yes or no: the file is refused, not read as off', async () => {
    await on()
    fs.writeFileSync(at(), fs.readFileSync(at(), 'utf8').replace('"required": true', '"required": "yes"'))
    expect(() => isIn(ANN, shown(ann))).toThrow(/cannot be read/)
    expect(start).toThrow(/cannot be read/)
  })
})
