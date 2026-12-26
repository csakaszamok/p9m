import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MIXED_READS } from '../../services/executor/boundary'
import { appFiles, ROOT } from '../helpers/importGraph'
import { letWebRead, letWebReadAll, READ_IN_SANDBOX, WEB_GID, WEB_UID, webCanRead } from '../../services/webUser'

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

describe('what the web reads in a sandbox folder', () => {
  /** The names these modules give the files they read there */
  it('every file name its modules read is on the list', () => {
    const text = (f: string) => fs.readFileSync(path.join(__dirname, '../../services', f), 'utf8')
    const names = new Set<string>()
    const modules = ['lock.ts', 'hold.ts', 'egress/state.ts', 'egress/gateways.ts', 'copyConsent.ts', 'backup/state.ts', 'sandboxView.ts', 'sandboxSsh.ts',
      'projectLink.ts', 'agentExport.ts', 'dockerAccess.ts', 'appNames.ts', 'appUrls.ts', 'appLinks.ts', 'tcpNames.ts', 'composeView.ts', 'claudeLogin.ts', 'declaredPorts.ts', 'lastRunning.ts', 'sleptByHand.ts']
    // ssh-key: its place, in sandboxSsh.ts, only to see whether it is there (hasGeneratedKey)
    const mayName = (m: string, n: string) => n === 'ssh-key' && m === 'sandboxSsh.ts'
    for (const m of modules) for (const x of text(m).matchAll(/['"`/]([a-z][\w-]*\.(?:json|jsonl|yml|toml)|ssh-key|authorized_keys|instance-name|created-in)['"`]/g)) if (!mayName(m, x[1])) names.add(x[1])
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

  it('the key files: all of them for the executor alone', () => {
    const text = (f: string) => fs.readFileSync(path.join(__dirname, '../../services/executor', f), 'utf8')
    expect(text('dockerKeys.ts')).toContain("f === 'key.pem' ? 0o600 : 0o644")
    expect(text('sshKeys.ts')).toMatch(/writeSandboxFile\(.*privateKey, 0o600\)/)
    expect(text('sandboxOps.ts')).toMatch(/registry\.hash`, .*\{ mode: 0o600 \}\)/)
  })

  it('no module of the web reads ssh-key', async () => {
    expect(READ_IN_SANDBOX.filter(f => /ssh-key$|key\.pem$|^certs\/client/.test(f))).toEqual([])
    // What gives its place, and what reads it, is the executor's (services/executor/boundary.ts)
    expect(MIXED_READS['services/sandboxSsh.ts']).not.toContain('keyFile')
    expect(await import('../../services/sandboxSsh')).not.toHaveProperty('readGeneratedKey')
    // Nobody else names the file (give.ts, the executor's, gets it on the disk); a route's path, the audit log's kind and a rule's name are not it
    const files = appFiles().filter(f => /['"`/]ssh-key['"`]/.test(fs.readFileSync(path.join(ROOT, f), 'utf8').replaceAll('sandboxes/[name]/ssh-key', '').replaceAll("kind: 'ssh-key'", '')))
    expect(files.sort()).toEqual(['services/executor/pool/give.ts', 'services/sandboxSsh.ts', 'services/secretRules.ts', 'services/webUser.ts'])
  })
})

describe.skipIf(!root || process.platform !== 'linux')('letWebRead', () => {
  const box = () => path.join(top, 'admin', 'p9m-a')

  it('the folder 0750 with the group; what the web reads readable to it; everything else as it was', () => {
    const dir = box()
    put(`${dir}/docker-compose.yml`, 0o644)
    put(`${dir}/lock.json`, 0o600); put(`${dir}/certs/server/cert.pem`, 0o600)
    fs.chmodSync(`${dir}/certs/server`, 0o700)
    const closed = ['certs/client/key.pem', 'certs/server/key.pem', 'ssh-key', 'registry.hash', 'backup-manifest.json', 'claude-code-keys.json', 'inner/claude-code/ssh_host_ed25519_key', 'ssh-host-keys/ssh_host_ed25519_key', 'something-else']
    for (const f of closed) put(`${dir}/${f}`, 0o600)
    fs.chmodSync(dir, 0o700)
    letWebRead(dir)
    expect([mode(dir), fs.statSync(dir).gid]).toEqual([0o750, WEB_GID])
    for (const f of ['lock.json', 'certs/server/cert.pem']) expect([f, mode(`${dir}/${f}`), fs.statSync(`${dir}/${f}`).gid]).toEqual([f, 0o640, WEB_GID])
    expect(webCanRead(fs.statSync(`${dir}/certs/server`))).toBe(true)
    for (const f of closed) expect([f, mode(`${dir}/${f}`), fs.statSync(`${dir}/${f}`).gid]).toEqual([f, 0o600, 0])
    expect(fs.statSync(`${dir}/docker-compose.yml`).gid).toBe(0) // anyone could read it: not touched
  })

  it("a server key an earlier release left readable to everyone is the executor's and the sandbox's alone", () => {
    const key = `${box()}/certs/server/key.pem`
    put(key, 0o644); put(`${box()}/certs/server/cert.pem`, 0o644)
    letWebRead(box())
    expect([mode(key), fs.statSync(key).gid, mode(`${box()}/certs/server/cert.pem`)]).toEqual([0o600, 0, 0o644])
  })

  it("a key that belongs to the web's own user, as in a folder copied on the host, becomes the executor's; one that cannot is named", () => {
    const client = `${box()}/certs/client`, key = `${client}/key.pem`
    put(key, 0o600)
    const theirs = () => { for (const p of [client, key]) { fs.chownSync(p, WEB_UID, WEB_GID); fs.chmodSync(p, p === key ? 0o600 : 0o700) } }
    theirs()
    letWebRead(box())
    expect([key, client].map(p => [fs.statSync(p).uid, mode(p)])).toEqual([[0, 0o600], [0, 0o700]])
    theirs()
    const real = fs.fchownSync
    const chown = vi.spyOn(fs, 'fchownSync').mockImplementation((fd, uid, gid) => { if (uid !== 0 || fs.fstatSync(fd).uid !== WEB_UID) real(fd, uid, gid) })
    expect(() => letWebRead(box())).toThrow(/certs\/client\/key\.pem.*the chown had no effect/)
    chown.mockRestore()
  })
  it("the Docker client key of a sandbox made before 0.26 is the executor's alone, and its folder closed to the web", () => {
    const client = `${box()}/certs/client`
    for (const [was, folder] of [[0o640, 0o755], [0o644, 0o750]]) {
      for (const f of ['ca.pem', 'cert.pem', 'key.pem']) put(`${client}/${f}`, f === 'key.pem' ? was : 0o644)
      for (const p of [client, `${client}/key.pem`]) fs.chownSync(p, 0, WEB_GID)
      fs.chmodSync(`${client}/key.pem`, was); fs.chmodSync(client, folder)
      letWebReadAll(top)
      expect([mode(`${client}/key.pem`), mode(client), webCanRead(fs.statSync(client))]).toEqual([0o600, 0o700, false])
    }
  })

  it("registry.hash of a sandbox made before 0.26, readable to all or to the web's group, is the executor's alone", () => {
    const hash = `${box()}/registry.hash`
    for (const [was, gid] of [[0o644, 0], [0o640, WEB_GID]]) {
      put(hash, was); fs.chownSync(hash, 0, gid); fs.chmodSync(hash, was)
      letWebReadAll(top)
      expect([mode(hash), webCanRead(fs.statSync(hash))]).toEqual([0o600, false])
    }
  })

  it("ssh-key of an existing sandbox, 0640 with the web's group, is 0600 after letWebRead", () => {
    const key = `${box()}/ssh-key`
    put(key, 0o640); fs.chownSync(key, 0, WEB_GID)
    letWebReadAll(top)
    expect(mode(key)).toBe(0o600)
    expect(webCanRead(fs.statSync(key))).toBe(false)
    fs.chmodSync(key, 0o644)
    letWebRead(box())
    expect(mode(key)).toBe(0o600)
  })

  it('a link in its place is not followed, nor one on the way to the server key', () => {
    const outside = path.join(top, 'outside'); put(`${outside}/secret`, 0o644); put(`${outside}/server/key.pem`, 0o644)
    fs.mkdirSync(box(), { recursive: true })
    fs.symlinkSync(`${outside}/secret`, `${box()}/ssh-key`)
    fs.symlinkSync(outside, `${box()}/certs`)
    letWebRead(box())
    expect([mode(`${outside}/secret`), mode(`${outside}/server/key.pem`)]).toEqual([0o644, 0o644])
  })

  it('the keys are closed also when the rest cannot be given to the web, and one that fails does not leave the other open', () => {
    const ssh = `${box()}/ssh-key`, server = `${box()}/certs/server/key.pem`
    put(ssh, 0o640); put(server, 0o644); put(`${box()}/lock.json`, 0o600)
    const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' })
    const chown = vi.spyOn(fs, 'fchownSync').mockImplementation(() => { throw eperm() })
    expect(() => letWebRead(box())).toThrow('EPERM')
    expect([mode(ssh), mode(server)]).toEqual([0o600, 0o600])
    chown.mockRestore()
    fs.chmodSync(ssh, 0o640); fs.chmodSync(server, 0o644)
    vi.spyOn(fs, 'fchmodSync').mockImplementationOnce(() => { throw eperm() })
    expect(() => letWebRead(box())).toThrow('EPERM')
    expect([mode(ssh), mode(server)]).toEqual([0o640, 0o600])
    expect(mode(`${box()}/lock.json`)).toBe(0o640) // the web still gets what is its own
  })

  it('a key that cannot be closed, or whose chmod does nothing: said as that, not as a folder the web cannot read', () => {
    const real = fs.fchmodSync
    for (const [why, chmod] of [[/EPERM/, () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }], [/no effect/, () => {}]] as const) {
      put(`${box()}/ssh-key`, 0o640); put(`${box()}/lock.json`, 0o600)
      fs.chmodSync(top, 0o755)
      vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, m) => { if (m === 0o600) return chmod(); real(fd, m) })
      const said: string[] = []
      letWebReadAll(top, s => said.push(s))
      vi.restoreAllMocks()
      expect(said).toHaveLength(1)
      expect(said[0]).toMatch(/p9m-a\/ssh-key/)
      expect(said[0]).toMatch(/p9m and others on the host may read/)
      expect(said[0]).toMatch(why)
      expect(said[0]).not.toMatch(/may not be able to read them/)
      expect(mode(`${box()}/lock.json`)).toBe(0o640)
    }
  })

  it('both wrong: both are said', () => {
    put(`${box()}/ssh-key`, 0o640); put(`${box()}/lock.json`, 0o600)
    const no = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
    vi.spyOn(fs, 'fchmodSync').mockImplementation(no); vi.spyOn(fs, 'fchownSync').mockImplementation(no)
    const said: string[] = []
    letWebReadAll(top, s => said.push(s))
    expect(said.map(s => /p9m and others on the host may read/.test(s) ? 'key' : 'folder').sort()).toEqual(['folder', 'key'])
  })

  it('a second time changes nothing', () => {
    put(`${box()}/lock.json`, 0o600); put(`${box()}/ssh-key`, 0o640); put(`${box()}/certs/server/key.pem`, 0o644)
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
    expect(said[0]).toMatch(/group 10001.*may not be able to read them.*docker compose up -d/)
    letWebReadAll(top, s => said.push(s))
    expect(said).toHaveLength(1)
    for (const d of ['', 'admin', 'u@x']) expect(webCanRead(fs.statSync(path.join(top, d))), d).toBe(true)
    for (const d of ['admin/p9m-a', 'u@x/p9m-b']) expect([mode(`${top}/${d}`), mode(`${top}/${d}/lock.json`)]).toEqual([0o750, 0o640])
    expect([mode(`${top}/.Bases`), mode(`${top}/.Bases/x/lock.json`)]).toEqual([0o700, 0o600])
  })

  it('hundreds of sandboxes are quick', () => {
    for (let i = 0; i < 500; i++) put(`${top}/admin/p9m-${i}/lock.json`, 0o600)
    const first = Date.now()
    letWebReadAll(top)
    const t = Date.now()
    expect(t - first).toBeLessThan(5000)
    letWebReadAll(top)
    expect(Date.now() - t).toBeLessThan(2000)
  }, 20_000) // making 500 of them takes its own time, on a slow disk seconds
})
