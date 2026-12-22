import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { giveWebItsFiles, letWebReadCerts, unusable } from '../../services/webData'

const root = process.getuid?.() === 0
const WEB = { uid: 10001, gid: 10001 }, ROOT = { uid: 0, gid: 0 }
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
const give = (user: { uid: number; gid: number }, more: Partial<Parameters<typeof giveWebItsFiles>[0]> = {}) =>
  giveWebItsFiles({ roots: [data], skip: [`${data}/executor`], user, log, ...more })
/** As that user: what a shell line says, or its error */
const as = (user: { uid: number; gid: number }, line: string) => { try { return execFileSync('sh', ['-c', line], { ...user, stdio: 'pipe' }).toString() } catch { return 'refused' } }

describe.skipIf(!root || process.platform !== 'linux')('giveWebItsFiles', () => {
  it("everything but the executor's; modes stay", () => {
    expect(give(WEB)).toEqual({ changed: 4, failed: [] })
    for (const p of ['', 'access-tokens.json', 'egress', 'egress/p9m-a.json']) expect(own(path.join(data, p)), p).toBe('10001:10001')
    for (const p of ['executor', 'executor/audit', 'executor/disk-usage.json']) expect(own(path.join(data, p)), p).toBe('0:0')
    expect(fs.statSync(`${data}/access-tokens.json`).mode & 0o777).toBe(0o600)
    expect(as(WEB, `echo x > ${data}/new && cat ${data}/access-tokens.json`)).toBe('[]')
  })

  it('a second run changes nothing, and asks for no change', () => {
    give(WEB)
    const chown = vi.fn()
    expect(give(WEB, { chown })).toEqual({ changed: 0, failed: [] })
    expect(chown).not.toHaveBeenCalled()
  })

  it('does not follow a link out of data/, at any depth', () => {
    fs.mkdirSync(`${top}/outside`); fs.writeFileSync(`${top}/outside/f`, '')
    fs.symlinkSync(`${top}/outside`, `${data}/link`); fs.symlinkSync(`${top}/outside/f`, `${data}/egress/link`)
    expect(give(WEB).failed).toEqual([])
    expect([own(`${top}/outside`), own(`${top}/outside/f`)]).toEqual(['0:0', '0:0'])
    expect(own(`${data}/link`)).toBe('10001:10001') // the link itself
  })

  it('a root that is itself a link, or not there: nothing', () => {
    fs.mkdirSync(`${top}/outside`); fs.writeFileSync(`${top}/outside/f`, ''); fs.symlinkSync(`${top}/outside`, `${top}/d2`)
    give(WEB, { roots: [`${top}/d2`, `${top}/none`] })
    expect([own(`${top}/outside`), own(`${top}/outside/f`)]).toEqual(['0:0', '0:0'])
  })

  it('back to root: what the web wrote as 10001 is changed back, an owner of the admin stays', () => {
    give(WEB)
    fs.writeFileSync(`${data}/logo.png`, ''); fs.chownSync(`${data}/logo.png`, 1000, 1000)
    expect(give(ROOT)).toEqual({ changed: 4, failed: [] })
    expect([own(data), own(`${data}/egress/p9m-a.json`), own(`${data}/logo.png`)]).toEqual(['0:0', '0:0', '1000:1000'])
    expect(give(ROOT).changed).toBe(0)
  })

  it.each([
    ['fails', () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) }],
    ['does nothing', () => {}],
  ])('a chown that %s: in failed, said once with the folder and the fix, nothing thrown, and the start goes on when a write works', (_, chown) => {
    const tried = vi.fn(chown)
    expect(give(WEB, { chown: tried })).toEqual({ changed: 0, failed: [data] })
    expect(tried).toHaveBeenCalledTimes(1) // not once for each file of a large data/
    expect(said).toHaveLength(1)
    expect(said[0]).toContain(data)
    expect(said[0]).toMatch(/chown -R 10001:10001.*WEB_USER=0:0.*docker compose up -d/)
    fs.chmodSync(data, 0o777)
    expect(as(WEB, `echo x > ${data}/new && echo ok`)).toBe('ok\n')
  })

  it('folders nested thousands deep do not stop it: what is too deep is in failed, said once, the rest is done', () => {
    execFileSync('sh', ['-c', 'cd "$1" && for i in 1 2 3; do mkdir -p "$2" && cd -P "$2" || exit 1; done', 'sh', `${data}/egress`, 'd/'.repeat(1000)])
    fs.writeFileSync(`${data}/zz-last`, '')
    const r = give(WEB)
    expect(r.failed).toHaveLength(1)
    expect(said.filter(s => s.includes('could not be given'))).toHaveLength(1)
    expect(said.join('').length).toBeLessThan(2000)
    expect(own(`${data}/zz-last`)).toBe('10001:10001')
    execFileSync('rm', ['-rf', `${data}/egress`])
  })

  it('a file that goes away meanwhile is no failure', () => {
    const real = fs.lchownSync
    expect(give(WEB, { chown: (p, u, g) => { if (p.endsWith('access-tokens.json')) fs.rmSync(p); real(p, u, g) } }).failed).toEqual([])
  })
})

describe.skipIf(!root || process.platform !== 'linux')('letWebReadCerts', () => {
  it("root's private key becomes readable to the web's group and to nobody else; one it can read is not touched", () => {
    const certs = `${top}/certs`
    fs.mkdirSync(certs, { mode: 0o700 })
    fs.writeFileSync(`${certs}/tls.crt`, 'C', { mode: 0o644 }); fs.writeFileSync(`${certs}/tls.key`, 'K', { mode: 0o600 }); fs.writeFileSync(`${certs}/ca.key`, 'X', { mode: 0o600 })
    expect(as(WEB, `cat ${certs}/tls.key`)).toBe('refused')
    expect(letWebReadCerts(certs, log)).toEqual([])
    expect(as(WEB, `cat ${certs}/tls.key`)).toBe('K')
    expect(as({ uid: 65534, gid: 65534 }, `cat ${certs}/tls.key`)).toBe('refused')
    expect([own(`${certs}/tls.key`), own(`${certs}/tls.crt`), own(`${certs}/ca.key`)]).toEqual(['0:10001', '0:0', '0:0'])
    said.length = 0
    letWebReadCerts(certs, log)
    expect(said).toEqual([])
  })
  it("a key another group reads keeps that group (another service's), and the log says what to do", () => {
    const certs = `${top}/certs`
    fs.mkdirSync(certs)
    fs.writeFileSync(`${certs}/tls.crt`, 'C'); fs.writeFileSync(`${certs}/tls.key`, 'K')
    fs.chownSync(`${certs}/tls.key`, 0, 113); fs.chmodSync(`${certs}/tls.key`, 0o640)
    expect(letWebReadCerts(certs, log)).toEqual([`${certs}/tls.key`])
    expect([own(`${certs}/tls.key`), fs.statSync(`${certs}/tls.key`).mode & 0o777]).toEqual(['0:113', 0o640])
    expect(said.join('\n')).toMatch(/tls\.key.*group 113.*copy/)
  })
  it.each([['empty', false], ["with a key only root reads", true]])('a closed certs/ of the admin (umask 027), %s: opened to enter, its owner and group stay', (_, key) => {
    const certs = `${top}/certs`
    fs.mkdirSync(`${certs}/live`, { recursive: true })
    if (key) {
      fs.writeFileSync(`${certs}/tls.crt`, 'C', { mode: 0o644 }); fs.writeFileSync(`${certs}/live/key.pem`, 'K', { mode: 0o600 })
      fs.symlinkSync('live/key.pem', `${certs}/tls.key`)
    }
    for (const d of [`${certs}/live`, certs]) { fs.chownSync(d, 1000, 1000); fs.chmodSync(d, 0o750) }
    expect(as(WEB, `ls ${certs} && echo ok`)).toBe('refused')
    expect(letWebReadCerts(certs, log)).toEqual([])
    expect([own(certs), fs.statSync(certs).mode & 0o7777]).toEqual(['1000:1000', 0o755])
    expect(as(WEB, `ls ${certs} >/dev/null && echo ok`)).toBe('ok\n')
    if (key) {
      expect([own(`${certs}/live`), fs.statSync(`${certs}/live`).mode & 0o7777]).toEqual(['1000:1000', 0o755])
      expect(as(WEB, `cat ${certs}/tls.key`)).toBe('K')
      expect(as({ uid: 65534, gid: 65534 }, `cat ${certs}/tls.key`)).toBe('refused')
    }
    said.length = 0
    letWebReadCerts(certs, log)
    expect(said).toEqual([])
  })
  const KEY = '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n', CERT = '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n'
  const NOBODY = { uid: 65534, gid: 65534 }
  const file = (p: string, text: string | Buffer, mode: number, id = 1000) => { fs.writeFileSync(p, text); fs.chownSync(p, id, id); fs.chmodSync(p, mode) }
  const modes = (dir: string, ...names: string[]) => names.map(n => (fs.statSync(path.join(dir, n)).mode & 0o7777).toString(8))
  /** certs/ 0750 of user 1000, with a key and a certificate anyone may read in it, and more keys around */
  const closedCerts = () => {
    const certs = `${top}/certs`
    fs.mkdirSync(`${certs}/open/deep`, { recursive: true }); fs.mkdirSync(`${certs}/shut`)
    file(`${certs}/tls.key`, KEY, 0o644); file(`${certs}/tls.crt`, CERT, 0o644)
    file(`${certs}/open/deep/old.pem`, CERT + KEY, 0o644); file(`${certs}/open/big`, Buffer.alloc(2 * 1024 * 1024, 97), 0o644); file(`${certs}/open/key.der`, Buffer.from([0x30, 0x82, 0, 1]), 0o644)
    file(`${certs}/shut/x.key`, KEY, 0o644); fs.chmodSync(`${certs}/shut`, 0o700)
    fs.chownSync(certs, 1000, 1000); fs.chmodSync(certs, 0o750)
    return certs
  }

  it('before a closed certs/ is opened, every key in it that anyone could then read is closed; certificates are not', () => {
    const certs = closedCerts()
    const order: string[] = [], real = fs.fchmodSync
    vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, m) => { order.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); real(fd, m) })
    expect(letWebReadCerts(certs, log)).toEqual([`${certs}/tls.key`]) // group 1000 may read it: left to that group
    expect(order.at(-1)).toBe(certs) // the folder last
    expect([own(certs), own(`${certs}/tls.key`)]).toEqual(['1000:1000', '1000:1000'])
    expect(modes(certs, '', 'tls.key', 'tls.crt', 'open/deep/old.pem', 'open/big', 'open/key.der')).toEqual(['755', '640', '644', '640', '640', '640'])
    expect(modes(certs, 'shut', 'shut/x.key')).toEqual(['700', '644']) // nobody can enter that one still
    for (const f of ['tls.key', 'open/deep/old.pem', 'shut/x.key']) expect(as(NOBODY, `cat ${certs}/${f}`), f).toBe('refused')
    expect(as(NOBODY, `cat ${certs}/tls.crt`)).toBe(CERT)
    expect(said.join('\n')).toContain('sudo chgrp 10001 certs/tls.key && docker compose restart p9m')
    order.length = 0
    letWebReadCerts(certs, log)
    expect(order).toEqual([])
  })
  it("root's own key in a closed certs/: closed to others, then the web's group reads it", () => {
    const certs = `${top}/certs`
    fs.mkdirSync(certs); file(`${certs}/tls.key`, KEY, 0o644, 0); file(`${certs}/tls.crt`, CERT, 0o644, 0); fs.chmodSync(certs, 0o700)
    expect(letWebReadCerts(certs, log)).toEqual([])
    expect([own(`${certs}/tls.key`), ...modes(certs, '', 'tls.key')]).toEqual(['0:10001', '705', '640'])
  })
  it("a closed certs/ of the web's own group: opened to that group only", () => {
    const certs = `${top}/certs`
    fs.mkdirSync(certs); file(`${certs}/tls.key`, KEY, 0o644, 0); fs.chownSync(certs, 0, 10001); fs.chmodSync(certs, 0o705)
    expect(as(WEB, `ls ${certs}`)).toBe('refused') // the group's bits count for it, not everyone's
    fs.chmodSync(certs, 0o700)
    expect(letWebReadCerts(certs, log)).toEqual([])
    expect(modes(certs, '', 'tls.key')).toEqual(['750', '644'])
    expect(as(WEB, `cat ${certs}/tls.key`)).toBe(KEY)
  })
  it.each([
    ['fails', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }],
    ['does nothing', () => {}],
  ])('a key whose chmod %s: the folder stays closed, the log says what to do, nothing is thrown', (_, act) => {
    const certs = closedCerts()
    const real = fs.fchmodSync
    vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, m) => { if (fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('tls.key')) act(); else real(fd, m) })
    expect(letWebReadCerts(certs, log)).toContain(certs)
    expect(modes(certs, '')).toEqual(['750'])
    expect(as(NOBODY, `cat ${certs}/tls.key`)).toBe('refused')
    expect(said.join('\n')).toContain('sudo chmod o-rwx certs/tls.key')
  })
  it('a certs/ that was open all along with a key anyone reads: said, nothing changed', () => {
    const certs = `${top}/certs`
    fs.mkdirSync(certs); file(`${certs}/tls.key`, KEY, 0o644); file(`${certs}/tls.crt`, CERT, 0o644)
    const chmod = vi.spyOn(fs, 'fchmodSync'), chown = vi.spyOn(fs, 'fchownSync')
    expect(letWebReadCerts(certs, log)).toEqual([])
    expect([chmod.mock.calls.length, chown.mock.calls.length]).toEqual([0, 0])
    expect(modes(certs, '', 'tls.key')).toEqual(['755', '644'])
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/every user of the host can read certs\/tls\.key.*sudo chmod o-rwx certs\/tls\.key && docker compose up -d/)
  })
  it('a link that leads out of certs/ is not followed', () => {
    fs.mkdirSync(`${top}/certs`); fs.writeFileSync(`${top}/shadow`, 'S', { mode: 0o600 }); fs.symlinkSync(`${top}/shadow`, `${top}/certs/tls.key`)
    letWebReadCerts(`${top}/certs`, log)
    expect([own(`${top}/shadow`), fs.statSync(`${top}/shadow`).mode & 0o777]).toEqual(['0:0', 0o600])
  })
})

describe('unusable: what the web cannot write or read, by trying', () => {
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
    expect(line).toMatch(/docker compose up -d.*WEB_USER=0:0/)
    errno = 'ENOSPC'
    expect(unusable({ write: [data], read: [] })).toEqual([])
  })
})
