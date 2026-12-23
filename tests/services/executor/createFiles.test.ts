import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { assertFilesThere, fileOf } from '../../../services/composeFiles'
import { stackOfFiles } from '../../../services/executor/ownFolders'
import { writePorts } from '../../../services/declaredPorts'

// The real create on a real folder (Docker and compose faked): the modes of the keys it writes, which decide what the
// web can read without root
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-create-'))
for (const [k, v] of Object.entries({ SANDBOXES_DIR: path.join(root, 'sb'), DEFAULT_TEMPLATE: 'empty', DEFAULT_RUNTIME: 'sysbox', HOST_ADDRESS: '127.0.0.1',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EGRESS_FIREWALL: 'off', EXECUTOR_DATA_DIR: path.join(root, 'data') })) vi.stubEnv(k, v)
vi.mock('../../../services/docker', () => ({
  listManagedContainers: vi.fn(async () => []), resolveHostSandboxesDir: vi.fn(async () => '/host/opt/sandboxes'), getContainerIdByName: vi.fn(async () => 'c'),
  getContainerStatus: vi.fn(async () => 'running'), engineApiVersion: vi.fn(async () => '1.48'), execRun: vi.fn(), listedSandboxState: vi.fn(async () => null), getSandboxState: vi.fn(async () => null), restartIfRunning: vi.fn(async () => {}), dockerSubnets: vi.fn(async () => []),
}))
vi.mock('../../../services/compose', () => ({
  composeUp: vi.fn(async (file: string) => { up(file) }), startUnderWay: vi.fn(() => false), composeUpInner: vi.fn(async () => {}), composeStop: vi.fn(async () => {}), composeStart: vi.fn(async () => {}), composeDown: vi.fn(async () => {}),
}))
/** What compose finds: the files the containers mount, each as it is at that moment */
const seen = new Map<string, Record<string, string>>()
function up(file: string): void {
  const dir = path.dirname(file)
  const doc = yaml.load(fs.readFileSync(file, 'utf8')) as { services: Record<string, { volumes?: unknown[] }> }
  assertFilesThere(file)
  seen.set(path.basename(dir), Object.fromEntries(Object.values(doc.services).flatMap(s => s.volumes ?? []).map(fileOf).filter(f => f !== null)
    .map(f => [f.file, fs.lstatSync(path.join(root, 'sb', f.own, f.file)).isDirectory() ? 'folder' : 'file'])))
}
vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: vi.fn(async () => 'p9m') }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<typeof import('../../../services/executor/systemBase')>()),
  ensureBase: vi.fn(async () => ({ ref: 'x', key: 'k', shift: { uid: 165536, gid: 165536 }, mountpoint: '/b' })), makeSystem: vi.fn(async () => { if (folders.noSystem) throw new Error('no space left'); return { system_base: '/b', system_dir: '/s' } }), removeSystemVolume: vi.fn(async () => {}) }))
vi.mock('../../../services/quota', () => ({ reserveWake: vi.fn(async () => ({ ok: true, release: () => {} })) }))
const folders = vi.hoisted(() => ({ gone: false, noSystem: false }))
vi.mock('../../../services/executor/refusedStarts', async orig => ({ ...(await orig<object>()), assertFoldersThere: (what: string) => { if (folders.gone) throw new Error(what) } }))
const { sandboxOps } = await import('../../../services/executor/sandboxOps')
const { rotateDockerKeys } = await import('../../../services/executor/dockerKeys')
const { addSandboxKey, writeAuthorizedKeys } = await import('../../../services/executor/sshKeys')
const { migrateVhostTimeout } = await import('../../../services/uploadTimeoutMigration')
const { migrateIsolatedNetwork } = await import('../../../services/networkMigration')
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe.skipIf(process.getuid?.() !== 0)("a new sandbox's folder", () => {
  it("the web's group reads the folder, and no key in it: the client's is the executor's, the server's the sandbox's too", async () => {
    await sandboxOps.createSandbox({ rawName: 'made', owner: 'admin', innerStack: false, ownerKeys: [] })
    const dir = path.join(root, 'sb', 'admin', 'p9m-made')
    const of = (f: string) => { const s = fs.statSync(path.join(dir, f)); return `${(s.mode & 0o7777).toString(8)} ${s.uid}:${s.gid}` }
    expect(of('')).toBe('750 0:10001')
    expect(of('certs/server/key.pem')).toBe('600 0:0')
    expect(of('certs/client/key.pem')).toBe('600 0:0')
    expect(of('certs/client')).toBe('700 0:0')
    expect(of('certs/server/cert.pem')).toBe('644 0:0')
  }, 60_000)
})

it('opt/sandboxes was empty at the start although Docker has sandboxes: none is made, or the next start would take the folder for whole', async () => {
  folders.gone = true
  await expect(sandboxOps.createSandbox({ rawName: 'nodisk', owner: 'admin', innerStack: false, ownerKeys: [] })).rejects.toThrow('No sandbox is made')
  folders.gone = false
  expect(fs.existsSync(path.join(root, 'sb', 'admin', 'p9m-nodisk'))).toBe(false)
})

it('its system folders cannot be made: nothing keeps the name', async () => {
  folders.noSystem = true
  await expect(sandboxOps.createSandbox({ rawName: 'nospace', owner: 'admin', innerStack: false, ownerKeys: [], runtime: 'sysbox-vm' })).rejects.toThrow('no space left')
  folders.noSystem = false
  // Not its business: the volume may be an earlier sandbox's, which it refused to build on
  expect((await import('../../../services/executor/systemBase')).removeSystemVolume).not.toHaveBeenCalled()
  expect(fs.existsSync(path.join(root, 'sb', 'admin', 'p9m-nospace'))).toBe(false)
})

describe('the files a sandbox mounts', () => {
  const docker = { 'certs/server': 'folder', 'instance-name': 'file', authorized_keys: 'file', 'ssh-host-keys': 'folder', inner: 'folder', 'daemon.json': 'file', 'frps.toml': 'file' }
  it.each([
    ['sysbox', docker], ['qemu', docker], ['kata', { ...docker, Corefile: 'file' }],
    ['sysbox-vm', { 'instance-name': 'file', authorized_keys: 'file', 'ssh-host-keys': 'folder', ports: 'folder', 'frps.toml': 'file' }],
  ])('%s: all there before compose makes the containers, since Docker makes none', async (runtime, files) => {
    await sandboxOps.createSandbox({ rawName: `${runtime.replace('-', '')}all`, owner: 'Ann@Example.com', innerStack: false, ownerKeys: [], runtime })
    expect(seen.get(`p9m-${runtime.replace('-', '')}all`)).toEqual(files)
  }, 60_000)

  it("no compose project of Purgatorium's own to name the volume after: refused, nothing written", async () => {
    vi.mocked(stackOfFiles).mockRejectedValueOnce(new Error('no compose project'))
    await expect(sandboxOps.createSandbox({ rawName: 'nostack', owner: 'admin', innerStack: false, ownerKeys: [] })).rejects.toThrow('no compose project')
    expect(fs.existsSync(path.join(root, 'sb', 'admin', 'p9m-nostack'))).toBe(false)
  })

  // A running container goes on seeing the file or folder it was started with: one put in its place would never reach it
  it('a new SSH key, new Docker keys and other ports are written into the same file or folder, and so is frps.toml by the migrations', async () => {
    await sandboxOps.createSandbox({ rawName: 'kept', owner: 'admin', innerStack: false, ownerKeys: [] })
    const users = path.join(root, 'sb', 'admin'), dir = path.join(users, 'p9m-kept')
    const files = Object.keys(docker)
    const inodes = () => Object.fromEntries(files.map(f => [f, fs.statSync(path.join(dir, f)).ino]))
    const before = inodes(), read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8')
    const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa'
    const cert = read('certs/server/cert.pem')
    expect(addSandboxKey('p9m-kept', KEY, [], users)).toEqual({ added: true })
    expect(read('authorized_keys')).toContain(KEY)
    writeAuthorizedKeys('p9m-kept', [`${KEY} again`], users)
    fs.writeFileSync(path.join(dir, 'daemon.json'), '{}')
    await rotateDockerKeys('p9m-kept', false, users)
    expect(read('certs/server/cert.pem')).not.toBe(cert)
    expect(read('daemon.json')).toContain('insecure-registries')
    expect(inodes()).toEqual(before)

    // frps.toml as releases before 0.21.10 and 0.12.23 left it, and what writes it at the start
    const toml = read('frps.toml')
    fs.writeFileSync(path.join(dir, 'frps.toml'), toml.replace(/^vhostHTTPTimeout.*\n/m, ''))
    expect(await migrateVhostTimeout(users)).toEqual(['p9m-kept'])
    expect(read('frps.toml')).toContain('vhostHTTPTimeout')
    const file = path.join(dir, 'docker-compose.yml'), doc = yaml.load(fs.readFileSync(file, 'utf8')) as { services: Record<string, { networks?: unknown }> }
    doc.services.frps.networks = { default: null }
    fs.writeFileSync(file, yaml.dump(doc))
    fs.writeFileSync(path.join(dir, 'frps.toml'), toml.replace(/^bindPort = .*$/m, 'bindPort = 7000'))
    expect(await migrateIsolatedNetwork(users)).toEqual(['p9m-kept'])
    expect(read('frps.toml')).not.toContain('bindPort = 7000')
    expect(inodes()).toEqual(before)

    writePorts('p9m-kept', [], { dir, instance: 'kept', domain: 'example.com' })
    const ports = fs.statSync(path.join(dir, 'ports')).ino
    writePorts('p9m-kept', [], { dir, instance: 'kept', domain: 'other.example' })
    expect(fs.statSync(path.join(dir, 'ports')).ino).toBe(ports)
  }, 60_000)
})
