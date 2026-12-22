import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { letWebRead, letWebReadAll, READ_IN_SANDBOX, WEB_GID, webCanRead, webUser } from '../../services/webUser'

const root = process.getuid?.() === 0
let top: string
const env = { ...process.env }
beforeEach(() => { top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-webuser-')) })
afterEach(() => { process.env = { ...env }; vi.restoreAllMocks(); fs.rmSync(top, { recursive: true, force: true }) })

const mode = (p: string) => fs.statSync(p).mode & 0o7777
function put(file: string, m: number, text = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text); fs.chmodSync(file, m)
}

describe('webUser', () => {
  it('root unless set', () => {
    expect(webUser({})).toEqual({ uid: 0, gid: 0 })
    expect(webUser({ WEB_USER: '' })).toEqual({ uid: 0, gid: 0 }) // compose hands on an empty line of .env as this
    expect(webUser({ WEB_USER: '0:0' })).toEqual({ uid: 0, gid: 0 })
  })
  it('10001:10001', () => { expect(webUser({ WEB_USER: '10001:10001' })).toEqual({ uid: 10001, gid: 10001 }) })
  it.each(['1000', 'root', '10001:0', '10001', '0', '10001:10001 '])('refuses %s, saying what it can be', v => {
    expect(() => webUser({ WEB_USER: v })).toThrow(/WEB_USER.*10001:10001.*0:0/)
  })
})

describe('what the web reads in a sandbox folder', () => {
  /** The names these modules give the files they read there */
  it('every file name its modules read is on the list', () => {
    const text = (f: string) => fs.readFileSync(path.join(__dirname, '../../services', f), 'utf8')
    const names = new Set<string>()
    const modules = ['lock.ts', 'hold.ts', 'egress/state.ts', 'egress/gateways.ts', 'copyConsent.ts', 'backup/state.ts', 'innerDocker.ts', 'sandboxView.ts', 'sandboxSsh.ts',
      'projectLink.ts', 'agentExport.ts', 'dockerAccess.ts', 'appNames.ts', 'appUrls.ts', 'appLinks.ts', 'tcpNames.ts', 'composeView.ts', 'claudeLogin.ts', 'declaredPorts.ts', 'lastRunning.ts', 'sleptByHand.ts']
    for (const m of modules) for (const x of text(m).matchAll(/['"`/]([a-z][\w-]*\.(?:json|jsonl|yml|toml)|ssh-key|authorized_keys|instance-name|created-in)['"`]/g)) names.add(x[1])
    // Not the web's to read, though a module it shares with the executor names them
    for (const n of ['backup-manifest.json', 'egress-move.json', 'backups-deleted.json', 'compose.yml', 'p9m.toml']) names.delete(n)
    const listed = new Set(READ_IN_SANDBOX.map(f => path.basename(f)))
    expect(names.size).toBeGreaterThan(12)
    expect([...names].filter(n => !listed.has(n))).toEqual([])
  })

  it.skipIf(!root)('each is written so that the group reads it, and nobody else what is secret', async () => {
    process.env.SANDBOXES_DIR = top
    const dir = path.join(top, 'admin', 'p9m-a')
    put(path.join(dir, 'docker-compose.yml'), 0o644, 'services: {}\n')
    const { setLock } = await import('../../services/lockWrite')
    const { holdSandbox } = await import('../../services/holdWrite')
    const { writeState } = await import('../../services/executor/egressFiles')
    const { writeBackupState } = await import('../../services/backup/stateWrite')
    const { grantCopyConsent, recordCopy } = await import('../../services/executor/copies')
    setLock('p9m-a', 'u@x', 'user')
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    writeBackupState('p9m-a', { backupId: 'x', enabled: false, enabledAt: '', schedule: {} as never, backups: [] })
    grantCopyConsent('p9m-a', 'u@x')
    recordCopy('p9m-a', { at: '', by: 'u@x', via: 'own' })
    holdSandbox('p9m-a', 'restore' as never, false)
    for (const f of ['lock.json', 'egress.json', 'backup.json', 'copy-consent.json', 'copy-log.jsonl', 'hold.json']) {
      const st = fs.statSync(path.join(dir, f))
      expect([f, (st.mode & 0o7777).toString(8), st.gid]).toEqual([f, '640', WEB_GID])
    }
  })

  it('the key files: the client key and the generated SSH key for the group, the server key for the executor alone', () => {
    const text = (f: string) => fs.readFileSync(path.join(__dirname, '../../services/executor', f), 'utf8')
    expect(text('dockerKeys.ts')).toContain("f !== 'key.pem' ? 0o644 : sub === 'client' ? WEB_READS : 0o600")
    expect(text('sshKeys.ts')).toMatch(/writeSandboxFile\(.*privateKey, WEB_READS\)/)
  })
})

describe.skipIf(!root || process.platform !== 'linux')('letWebRead', () => {
  const box = () => path.join(top, 'admin', 'p9m-a')

  it('the folder 0750 with the group; what the web reads readable to it; everything else as it was', () => {
    const dir = box()
    put(`${dir}/docker-compose.yml`, 0o644)
    put(`${dir}/lock.json`, 0o600); put(`${dir}/certs/client/key.pem`, 0o600); put(`${dir}/ssh-key`, 0o600)
    fs.chmodSync(`${dir}/certs/client`, 0o700)
    const closed = ['certs/server/key.pem', 'backup-manifest.json', 'claude-code-keys.json', 'inner/claude-code/ssh_host_ed25519_key', 'ssh-host-keys/ssh_host_ed25519_key', 'something-else']
    for (const f of closed) put(`${dir}/${f}`, 0o600)
    fs.chmodSync(dir, 0o700)
    letWebRead(dir)
    expect([mode(dir), fs.statSync(dir).gid]).toEqual([0o750, WEB_GID])
    for (const f of ['lock.json', 'certs/client/key.pem', 'ssh-key']) expect([f, mode(`${dir}/${f}`), fs.statSync(`${dir}/${f}`).gid]).toEqual([f, 0o640, WEB_GID])
    expect(webCanRead(fs.statSync(`${dir}/certs/client`))).toBe(true)
    for (const f of closed) expect([f, mode(`${dir}/${f}`), fs.statSync(`${dir}/${f}`).gid]).toEqual([f, 0o600, 0])
    expect(fs.statSync(`${dir}/docker-compose.yml`).gid).toBe(0) // anyone could read it: not touched
  })

  it("a server key an earlier release left readable to everyone is the executor's and the sandbox's alone", () => {
    const key = `${box()}/certs/server/key.pem`
    put(key, 0o644); put(`${box()}/certs/server/cert.pem`, 0o644)
    letWebRead(box())
    expect([mode(key), fs.statSync(key).gid, mode(`${box()}/certs/server/cert.pem`)]).toEqual([0o600, 0, 0o644])
  })

  it('a second time changes nothing', () => {
    put(`${box()}/lock.json`, 0o600)
    letWebRead(box())
    const chown = vi.spyOn(fs, 'fchownSync'), chmod = vi.spyOn(fs, 'fchmodSync')
    letWebRead(box())
    expect([chown.mock.calls.length, chmod.mock.calls.length]).toEqual([0, 0])
  })

  it('follows no link a sandbox left there', () => {
    const outside = path.join(top, 'outside'); put(`${outside}/ssh_host_rsa_key.pub`, 0o600); put(`${outside}/secret`, 0o600)
    fs.mkdirSync(box(), { recursive: true })
    fs.symlinkSync(outside, `${box()}/ssh-host-keys`)
    fs.symlinkSync(`${outside}/secret`, `${box()}/ssh-key`)
    letWebRead(box())
    expect([mode(`${outside}/ssh_host_rsa_key.pub`), mode(`${outside}/secret`)]).toEqual([0o600, 0o600])
  })

  it('does not arm a setuid file a sandbox left under a key\'s name', () => {
    const f = `${box()}/ssh-host-keys/ssh_host_rsa_key.pub`
    put(f, 0o4700)
    letWebRead(box())
    expect(mode(f)).toBe(0o740)
  })

  it('all of them at the start: owner folders too, never the bases; one that fails is said and stops nothing', () => {
    put(`${top}/admin/p9m-a/lock.json`, 0o600); put(`${top}/u@x/p9m-b/lock.json`, 0o600); put(`${top}/.Bases/x/lock.json`, 0o600)
    for (const d of ['', 'admin', 'u@x', '.Bases']) fs.chmodSync(path.join(top, d), 0o700)
    const real = fs.fchownSync; let first = true
    vi.spyOn(fs, 'fchownSync').mockImplementation((...a) => { if (first) { first = false; throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } return real(...a) })
    const said: string[] = []
    letWebReadAll(top, s => said.push(s))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/WEB_USER=0:0/)
    letWebReadAll(top, s => said.push(s))
    expect(said).toHaveLength(1)
    for (const d of ['', 'admin', 'u@x']) expect(webCanRead(fs.statSync(path.join(top, d))), d).toBe(true)
    for (const d of ['admin/p9m-a', 'u@x/p9m-b']) expect([mode(`${top}/${d}`), mode(`${top}/${d}/lock.json`)]).toEqual([0o750, 0o640])
    expect([mode(`${top}/.Bases`), mode(`${top}/.Bases/x/lock.json`)]).toEqual([0o700, 0o600])
  })

  it('hundreds of sandboxes are quick', () => {
    for (let i = 0; i < 500; i++) put(`${top}/admin/p9m-${i}/lock.json`, 0o600)
    letWebReadAll(top)
    const t = Date.now()
    letWebReadAll(top)
    expect(Date.now() - t).toBeLessThan(2000)
  })
})
