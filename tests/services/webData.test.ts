import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { certsUnreadable, copyCerts, dropOldRegistryKey, giveGatewayItsFolder, giveKeysItsFolder, giveKeysItsStore, giveReaderItsFolders, giveWebItsFiles, unusable } from '../../services/webData'
import { certsPresent, syncTlsConfig, tlsPair } from '../../services/tlsConfig'
import { certPair } from '../helpers/certPair'

const root = process.getuid?.() === 0
const WEB = { uid: 10001, gid: 10001 }
let top: string, data: string
const said: string[] = []
const log = (s: string) => { said.push(s) }
beforeEach(() => {
  said.length = 0
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-webdata-')); fs.chmodSync(top, 0o755)
  data = path.join(top, 'data')
  fs.mkdirSync(`${data}/egress`, { recursive: true }); fs.mkdirSync(`${data}/executor/audit`, { recursive: true })
  fs.writeFileSync(`${data}/access-tokens.json`, '[]', { mode: 0o600 })
  fs.writeFileSync(`${data}/egress/p9m-a.json`, '{}', { mode: 0o600 })
  fs.writeFileSync(`${data}/executor/disk-usage.json`, '{}')
})
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(top, { recursive: true, force: true }) })
const own = (p: string) => { const s = fs.lstatSync(p); return `${s.uid}:${s.gid}` }
const give = (more: Partial<Parameters<typeof giveWebItsFiles>[0]> = {}) =>
  giveWebItsFiles({ roots: [data], skip: [`${data}/executor`], log, ...more })
/** As that user: what a shell line says, or its error */
const as = (user: { uid: number; gid: number }, line: string) => { try { return execFileSync('sh', ['-c', line], { ...user, stdio: 'pipe' }).toString() } catch { return 'refused' } }

it.skipIf(!root || process.platform !== 'linux')("p9m-inner's two folders: the executor's side is nobody else's, the web comes into the other but cannot write there", () => {
  const ops = path.join(top, 'ops'), carry = path.join(top, 'carry'), INNER = { uid: 10003, gid: 10001 }
  for (const d of [ops, carry]) fs.mkdirSync(d)
  for (let i = 0; i < 2; i++) giveReaderItsFolders({ ops, carry })
  for (const d of [ops, carry]) expect(as(INNER, `echo x > ${d}/f && cat ${d}/f`)).toBe('x\n')
  fs.chmodSync(`${carry}/f`, 0o660)
  expect([as(WEB, `ls ${ops}`), as(WEB, `cat ${carry}/f`), as(WEB, `echo y > ${carry}/g`)]).toEqual(['refused', 'x\n', 'refused'])
})

it.skipIf(!root || process.platform !== 'linux')("p9m-gateway's folder: the web makes its socket there, the gateway comes in and writes nothing, others see nothing; again on every up", () => {
  const GATEWAY = { uid: 10007, gid: 10007 }
  const dir = path.join(top, 'gateway'); fs.mkdirSync(dir, { mode: 0o777 })
  for (let i = 0; i < 2; i++) giveGatewayItsFolder(dir)
  expect(as(WEB, `echo x > ${dir}/f && cat ${dir}/f`)).toBe('x\n')
  expect([as(GATEWAY, `cat ${dir}/f`), as(GATEWAY, `echo y > ${dir}/g`), as({ uid: 10003, gid: 10001 }, `ls ${dir}`)]).toEqual(['x\n', 'refused', 'refused'])
})

it.skipIf(!root || process.platform !== 'linux')("p9m-keys' folder: it and the web make their sockets there, others see nothing; again on every up", () => {
  const KEYS = { uid: 10008, gid: 10008 }
  const dir = path.join(top, 'keys'); fs.mkdirSync(dir, { mode: 0o777 })
  for (let i = 0; i < 2; i++) giveKeysItsFolder(dir)
  expect([as(WEB, `echo x > ${dir}/web && cat ${dir}/web`), as(KEYS, `echo y > ${dir}/keys && cat ${dir}/keys`), as({ uid: 10007, gid: 10007 }, `ls ${dir}`)]).toEqual(['x\n', 'y\n', 'refused'])
})

it.skipIf(!root || process.platform !== 'linux')("p9m-keys' own folders: the web does not get in", () => {
  const dir = path.join(top, 'keys-store'); fs.mkdirSync(dir, { mode: 0o777 })
  for (let i = 0; i < 2; i++) giveKeysItsStore([dir])
  expect([as({ uid: 10008, gid: 10008 }, `echo x > ${dir}/f && cat ${dir}/f`), as(WEB, `ls ${dir}`)]).toEqual(['x\n', 'refused'])
})

describe.skipIf(!root || process.platform !== 'linux')('giveWebItsFiles', () => {
  it("everything but the executor's; modes stay", () => {
    expect(give()).toEqual({ changed: 4, failed: [] })
    for (const p of ['', 'access-tokens.json', 'egress', 'egress/p9m-a.json']) expect(own(path.join(data, p)), p).toBe('10001:10001')
    for (const p of ['executor', 'executor/audit', 'executor/disk-usage.json']) expect(own(path.join(data, p)), p).toBe('0:0')
    expect(fs.statSync(`${data}/access-tokens.json`).mode & 0o777).toBe(0o600)
    expect(as(WEB, `echo x > ${data}/new && cat ${data}/access-tokens.json`)).toBe('[]')
  })

  it('a second run changes nothing, and asks for no change', () => {
    give()
    const chown = vi.fn()
    expect(give({ chown })).toEqual({ changed: 0, failed: [] })
    expect(chown).not.toHaveBeenCalled()
  })

  it('does not follow a link out of data/, at any depth', () => {
    fs.mkdirSync(`${top}/outside`); fs.writeFileSync(`${top}/outside/f`, '')
    fs.symlinkSync(`${top}/outside`, `${data}/link`); fs.symlinkSync(`${top}/outside/f`, `${data}/egress/link`)
    expect(give().failed).toEqual([])
    expect([own(`${top}/outside`), own(`${top}/outside/f`)]).toEqual(['0:0', '0:0'])
    expect(own(`${data}/link`)).toBe('10001:10001') // the link itself
  })

  it('a root that is itself a link, or not there: nothing', () => {
    fs.mkdirSync(`${top}/outside`); fs.writeFileSync(`${top}/outside/f`, ''); fs.symlinkSync(`${top}/outside`, `${top}/d2`)
    give({ roots: [`${top}/d2`, `${top}/none`] })
    expect([own(`${top}/outside`), own(`${top}/outside/f`)]).toEqual(['0:0', '0:0'])
  })

  it.each([
    ['fails', () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) }],
    ['does nothing', () => {}],
  ])('a chown that %s: in failed, said once with the folder and the fix, nothing thrown, and the start goes on when a write works', (_, chown) => {
    const tried = vi.fn(chown)
    expect(give({ chown: tried })).toEqual({ changed: 0, failed: [data] })
    expect(tried).toHaveBeenCalledTimes(1) // not once for each file of a large data/
    expect(said).toHaveLength(1)
    expect(said[0]).toContain(data)
    expect(said[0]).toMatch(/chown -h 10001:10001.*docker compose up -d/)
    fs.chmodSync(data, 0o777)
    expect(as(WEB, `echo x > ${data}/new && echo ok`)).toBe('ok\n')
  })

  it("the fix leaves out what is another service's: run as it is said, their files stay theirs", () => {
    fs.mkdirSync(`${data}/login`); fs.writeFileSync(`${data}/login/access-tokens.json`, '[]')
    give({ chown: () => {}, skip: [`${data}/executor`, `${data}/login`] })
    const line = /in that folder on the host: (find .* \+)/.exec(said[0])![1]
    execFileSync('sh', ['-c', line], { cwd: data })
    for (const p of ['', 'access-tokens.json', 'egress/p9m-a.json']) expect(own(path.join(data, p)), p).toBe('10001:10001')
    for (const p of ['executor', 'executor/disk-usage.json', 'login', 'login/access-tokens.json']) expect(own(path.join(data, p)), p).toBe('0:0')
  })

  it('folders nested thousands deep do not stop it: what is too deep is in failed, said once, the rest is done', () => {
    execFileSync('sh', ['-c', 'cd "$1" && for i in 1 2 3; do mkdir -p "$2" && cd -P "$2" || exit 1; done', 'sh', `${data}/egress`, 'd/'.repeat(1000)])
    fs.writeFileSync(`${data}/zz-last`, '')
    const r = give()
    expect(r.failed).toHaveLength(1)
    expect(said.filter(s => s.includes('could not be given'))).toHaveLength(1)
    expect(said.join('').length).toBeLessThan(2000)
    expect(own(`${data}/zz-last`)).toBe('10001:10001')
    execFileSync('rm', ['-rf', `${data}/egress`])
  })

  it('a file that goes away meanwhile is no failure', () => {
    const real = fs.lchownSync
    expect(give({ chown: (p, u, g) => { if (p.endsWith('access-tokens.json')) fs.rmSync(p); real(p, u, g) } }).failed).toEqual([])
  })
})

describe.skipIf(!root || process.platform !== 'linux')('copyCerts: the TLS files for a web without root', () => {
  let certs: string, box: string, copy: string
  beforeEach(() => { certs = `${top}/certs`; box = `${top}/web-certs`; copy = `${box}/tls.json`; fs.mkdirSync(certs); fs.mkdirSync(box) })
  const run = () => copyCerts({ certDir: certs, copy, log })
  /** certs/ as umask 027 or certbot leaves it: links into live/, everything closed to the web */
  const closed = (cert: string, key: string) => {
    fs.mkdirSync(`${certs}/live`, { recursive: true })
    fs.writeFileSync(`${certs}/live/cert.pem`, cert, { mode: 0o640 }); fs.writeFileSync(`${certs}/live/key.pem`, key, { mode: 0o600 })
    for (const [l, f] of [['tls.crt', 'cert.pem'], ['tls.key', 'key.pem']]) { fs.rmSync(`${certs}/${l}`, { force: true }); fs.symlinkSync(`live/${f}`, `${certs}/${l}`) }
    fs.chmodSync(`${certs}/live`, 0o700); fs.chownSync(certs, 1000, 1000); fs.chmodSync(certs, 0o750)
  }
  /** What the web finds, as its own user: this process's effective ids for the time of the call */
  const asWeb = <T>(work: () => T): T => {
    process.setegid!(10001); process.seteuid!(10001)
    try { return work() } finally { process.seteuid!(0); process.setegid!(0) }
  }
  const web = () => asWeb(() => tlsPair(certs, copy))
  const state = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).concat('.').sort().map(f => { const s = fs.lstatSync(path.join(dir, f)); return `${f} ${s.uid}:${s.gid} ${s.mode.toString(8)} ${s.mtimeMs} ${s.ctimeMs}` })

  it("a closed certs/: the web's user alone reads the copy, and nothing in certs/ changed", () => {
    const a = certPair('a.test')
    closed(a.cert, a.key)
    const before = state(certs)
    expect(() => web()).toThrow(/EACCES/)
    run()
    expect(web()).toEqual(a)
    expect(state(certs)).toEqual(before)
    expect([own(box), fs.statSync(box).mode & 0o7777, own(copy), fs.statSync(copy).mode & 0o7777]).toEqual(['10001:10001', 0o700, '10001:10001', 0o400])
    expect(fs.readdirSync(box)).toEqual(['tls.json']) // no temporary file left
    expect(as({ uid: 65534, gid: 65534 }, `cat ${copy}`)).toBe('refused')
    expect(said).toHaveLength(1)
    run()
    expect(said).toHaveLength(1) // said once, not at every up
  })
  it('a renewal: files it can read are used at once; else the older copy, both files of it, until the next up', () => {
    closed('C', 'K'); run()
    closed('C2', 'K2'); fs.chmodSync(certs, 0o755); fs.chmodSync(`${certs}/live`, 0o755); fs.chmodSync(`${certs}/live/cert.pem`, 0o644)
    expect(web()).toEqual({ cert: 'C', key: 'K' }) // the new certificate alone is readable: not mixed with the old key
    fs.chmodSync(`${certs}/live/key.pem`, 0o644)
    expect(web()).toEqual({ cert: 'C2', key: 'K2' })
    closed('C3', 'K3'); run()
    expect(web()).toEqual({ cert: 'C3', key: 'K3' })
  })
  it.each([['no file', []], ['only a certificate', ['tls.crt']], ['only a key', ['tls.key']]])('%s in a closed certs/: an older copy goes, and the web takes it for none', (_, files) => {
    closed('C', 'K'); run()
    for (const f of ['tls.crt', 'tls.key']) if (!files.includes(f)) fs.rmSync(`${certs}/${f}`)
    run()
    expect(fs.readFileSync(copy, 'utf8')).not.toContain('K')
    expect(web()).toBe(null)
    expect(asWeb(() => [certsPresent(certs, copy), certsUnreadable(certs, copy)])).toEqual([false, []])
  })
  it('one of the two gone from a certs/ it can look into: none, whatever the copy says', () => {
    closed('C', 'K'); run()
    fs.chmodSync(certs, 0o755); fs.rmSync(`${certs}/tls.key`)
    expect(web()).toBe(null)
  })
  it('the one-shot cannot read it: an older copy stays; without one HTTPS is not taken for off, and the web says why', () => {
    const fails = () => {
      const real = fs.readFileSync
      vi.spyOn(fs, 'readFileSync').mockImplementation(((p: string, ...a: []) => { if (String(p).startsWith(certs)) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' }); return real(p, ...a) }) as typeof fs.readFileSync)
      run()
      vi.restoreAllMocks()
    }
    closed('C', 'K'); run(); fails()
    expect(web()).toEqual({ cert: 'C', key: 'K' })
    expect(said.at(-1)).toMatch(/certs\/.*EACCES/)
    // The last up found none, then one was put there that could not be copied
    fs.rmSync(`${certs}/tls.key`); run(); closed('C', 'K'); fails()
    expect(asWeb(() => certsPresent(certs, copy))).toBe(true)
    expect(asWeb(() => certsUnreadable(certs, copy)).join('\n')).toMatch(/EACCES.*docker compose up -d.*p9m-web-data/)
  })
  it('an older "none" is not believed when the web sees both names: HTTPS stays on, and the web says why it stops', () => {
    run() // the last up found nothing
    closed('C', 'K'); fs.chmodSync(certs, 0o755); fs.chmodSync(`${certs}/live`, 0o755) // a renewal: only the key is closed
    expect(fs.readFileSync(copy, 'utf8')).toBe('null')
    expect(() => web()).toThrow(/EACCES/)
    expect(asWeb(() => certsPresent(certs, copy))).toBe(true)
    expect(asWeb(() => certsUnreadable(certs, copy))).toHaveLength(1)
  })
  it('a certs/ it cannot look into and an older "none": HTTPS that was on stays on, and the log says what to do; off stays off', () => {
    const dynamic = `${top}/dynamic`, yml = `${dynamic}/tls.yml`
    fs.mkdirSync(dynamic); fs.chownSync(dynamic, 10001, 10001)
    fs.chownSync(certs, 1000, 1000); fs.chmodSync(certs, 0o750); run() // not group 0: this process keeps that one
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sync = () => asWeb(() => [syncTlsConfig(certs, dynamic, copy), certsPresent(certs, copy, dynamic)])
    expect(sync()).toEqual(['disabled', false])
    expect(warned).not.toHaveBeenCalled()
    fs.writeFileSync(yml, 'x'); fs.chownSync(yml, 10001, 10001)
    expect(sync()).toEqual(['enabled', true])
    expect(fs.existsSync(yml)).toBe(true)
    expect(warned.mock.calls.flat().join('\n')).toMatch(/docker compose up -d.*docker compose restart p9m.*dynamic\/tls\.yml/)
    fs.chmodSync(certs, 0o755) // it can look: there is none
    expect(sync()).toEqual(['disabled', false])
    expect(fs.existsSync(yml)).toBe(false)
  })
  it('two files that do not belong together, or one caught empty: a good older copy stays, said why', () => {
    const a = certPair('a.test'), b = certPair('b.test')
    closed(a.cert, a.key); run()
    for (const [cert, key, why] of [[b.cert, a.key, /does not belong/], [b.cert, '', /tls\.key/], ['', b.key, /tls\.crt/]] as const) {
      said.length = 0
      closed(cert, key); run()
      expect(web()).toEqual(a)
      expect(said.join('\n')).toMatch(why)
      expect(said.join('\n')).toContain('keeps the older copy of the certificate, unless it can read certs/ itself.')
    }
    closed(b.cert, b.key); run()
    expect(web()).toEqual(b)
  })
  it('such files with no good older copy: copied as they are (HTTPS is on all the same, the web can start), and said', () => {
    const a = certPair('a.test'), b = certPair('b.test')
    run()
    closed(b.cert, a.key); run()
    expect(web()).toEqual({ cert: b.cert, key: a.key })
    expect(said.join('\n')).toMatch(/does not belong/)
  })
  it('a copy that cannot be written whole: the older one stays as it was', () => {
    closed('C', 'K'); run()
    closed('C2', 'K2')
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) })
    run()
    expect(web()).toEqual({ cert: 'C', key: 'K' })
    expect(fs.readdirSync(box)).toEqual(['tls.json'])
  })
})

describe("the registry's key pair from before 0.26", () => {
  const OLD = ['registry-auth.key', 'registry-auth.crt']
  const all = () => (fs.readdirSync(top, { recursive: true }) as string[]).sort()

  it('is deleted, and nothing else; the second time there is nothing to say', () => {
    for (const f of ['registry-notify.secret', 'registry-scans.json', 'registry-auth.key.mine']) fs.writeFileSync(path.join(data, f), 'x')
    const rest = all()
    for (const f of OLD) fs.writeFileSync(path.join(data, f), 'x')
    dropOldRegistryKey(data, log)
    expect(all()).toEqual(rest)
    expect(said).toHaveLength(1)
    dropOldRegistryKey(data, log)
    expect(said).toHaveLength(1)
  })
  it.skipIf(process.platform === 'win32')('a link goes, what it points to stays', () => {
    fs.mkdirSync(`${top}/outside`); fs.writeFileSync(`${top}/outside/f`, 'x')
    fs.symlinkSync(`${top}/outside/f`, path.join(data, OLD[0])); fs.symlinkSync(`${top}/outside`, path.join(data, OLD[1]))
    dropOldRegistryKey(data, log)
    expect(OLD.filter(f => fs.lstatSync(path.join(data, f), { throwIfNoEntry: false }))).toEqual([])
    expect(fs.readFileSync(`${top}/outside/f`, 'utf8')).toBe('x')
  })
  it('a key that cannot be deleted keeps its certificate (0.25 does not start with a key alone), and is said', () => {
    fs.mkdirSync(path.join(data, OLD[0])); fs.writeFileSync(path.join(data, OLD[1]), 'x')
    dropOldRegistryKey(data, log)
    expect(OLD.every(f => fs.existsSync(path.join(data, f)))).toBe(true)
    expect(said[0]).toMatch(/registry-auth\.key could not be deleted.*by hand/)
  })
})

describe('unusable: what the web cannot write or read, by trying', () => {
  it('no advice of this side names WEB_USER: it is refused at the start', () => {
    for (const f of ['webData.ts', 'webDataRun.ts', 'webUser.ts', 'tlsConfig.ts']) expect(fs.readFileSync(path.join(__dirname, '../../services', f), 'utf8'), f).not.toContain('WEB_USER')
  })
  it('nothing to say when it can, and no file left behind; a folder that is not there is not its matter', () => {
    expect(unusable({ write: [data, `${top}/none`], read: [data, `${top}/none`] })).toEqual([])
    expect(fs.readdirSync(data).sort()).toEqual(['access-tokens.json', 'egress', 'executor'])
  })
  it('names the folder and what to do; a full disk is no reason', () => {
    const real = fs.writeFileSync
    let errno = 'EACCES'
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...a) => { if (String(a[0]).startsWith(data)) throw Object.assign(new Error(errno), { code: errno }); return real(...a) })
    const [line] = unusable({ write: [data], read: [] })
    expect(line).toContain(`cannot write in ${data}`)
    expect(line).toMatch(/docker compose up -d.*fix the owner or the mode/)
    errno = 'ENOSPC'
    expect(unusable({ write: [data], read: [] })).toEqual([])
  })
})
