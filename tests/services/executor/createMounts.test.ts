import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import yaml from 'js-yaml'

// The real create on a real folder, with host folders asked for in it; Docker and compose faked
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-mounts-')).replace(/\\/g, '/')
for (const [k, v] of Object.entries({ SANDBOXES_DIR: `${root}/sb`, HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EXECUTOR_DATA_DIR: `${root}/data`, SANDBOX_SUBNET_POOL: '10.99.0.0/24' })) vi.stubEnv(k, v)
const said = vi.hoisted(() => ({ calls: [] as string[], looks: [] as string[][], volumes: [] as string[], mountinfo: '', fails: '', desktop: false, stack: true, gateway: 'active' }))
/** The throw-away container that looks at a folder */
vi.mock('node:child_process', async orig => {
  const real = await orig<typeof import('node:child_process')>()
  const execFile = ((...a: unknown[]) => (real.execFile as (...a: unknown[]) => unknown)(...a)) as unknown as Record<symbol, unknown>
  execFile[promisify.custom] = async (file: string, args: string[], o: object) => {
    if (file !== 'docker' || args[0] !== 'run') return (real.execFile as unknown as Record<symbol, (...a: unknown[]) => unknown>)[promisify.custom](file, args, o)
    said.looks.push(args)
    if (said.fails) throw Object.assign(new Error('Command failed'), { stderr: said.fails })
    return { stdout: said.mountinfo, stderr: '' }
  }
  return { ...real, execFile }
})
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ listNetworks: async () => [], listContainers: async () => [], info: async () => ({}),
  getVolume: (name: string) => ({ inspect: async () => { said.volumes.push(name); return {} } }), getContainer: () => ({ inspect: async () => ({ Mounts: [], NetworkSettings: { Networks: {} }, Config: { Labels: {} } }) }) }) }))
vi.mock('../../../services/docker', async orig => ({ ...(await orig<object>()),
  listManagedContainers: async () => [], resolveHostSandboxesDir: async () => '/host/opt/sandboxes', engineApiVersion: async () => '1.48',
  restartIfRunning: vi.fn(async () => {}), dockerSubnets: async () => [], execRun: vi.fn(), getSandboxState: async () => null, listedSandboxState: async () => null, projectContainers: async () => [],
}))
vi.mock('../../../services/compose', async orig => {
  const { configOf } = await import('../../helpers/composeBodies')
  return { ...(await orig<object>()),
    composeConfig: async (text: string, dir: string) => configOf(text, path.basename(dir)),
    composeUp: async () => { said.calls.push('compose up') }, composeUpInner: async () => { said.calls.push('inner up'); return 1 }, startUnderWay: () => false, composeStop: vi.fn(), composeStart: vi.fn(), composeDown: vi.fn(),
  }
})
vi.mock('../../../services/qemuHost', async orig => ({ ...(await orig<object>()), onDockerDesktop: async () => said.desktop }))
vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: async () => 'p9m', ownStack: async () => 'p9m',
  ownFolders: async () => { if (!said.stack) throw new Error('Docker does not answer'); return [{ path: '/srv/p9m', what: "Purgatorium's own folder" }] } }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), ensureBase: async () => ({}), makeSystem: async () => ({ system_base: 'base', system_dir: 'dir' }) }))
vi.mock('../../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatusSettled: async () => said.gateway }))

const { sandboxOps } = await import('../../../services/executor/sandboxOps')
const { hostRootVolume } = await import('../../../services/dockerFilter/volumeNames')
const { MountError, readMounts } = await import('../../../services/hostMounts')
type HostMount = import('../../../services/hostMounts').HostMount

const info = (options: string) => `701 700 8:1 /srv/shared/shop /m ${options} - ext4 /dev/sda1 rw`
const PLAIN = info('ro,relatime'), HARD = info('ro,nosuid,nodev,relatime')
const FOLDER: HostMount = { host: "/srv/shared/Éva's shop", target: '/mnt/workspace', readonly: false }
const create = (rawName: string, mounts: HostMount[] | undefined, more: object = {}) =>
  sandboxOps.createSandbox({ rawName, owner: 'admin', innerStack: false, template: 'empty', runtime: 'sysbox', ownerKeys: [], ...(mounts ? { mounts } : {}), ...more })
const fileOf = (raw: string) => fs.readFileSync(`${root}/sb/admin/p9m-${raw}/docker-compose.yml`, 'utf8')
/** Everything there, before and after: a refusal leaves no folder, no claimed name */
const everything = () => fs.readdirSync(root, { recursive: true }).map(String).sort()
const refused = async (raw: string, mounts: HostMount[] | undefined, more: object = {}) => {
  const before = everything()
  const err = await create(raw, mounts, more).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(MountError)
  expect((err as { status: number }).status).toBe(400)
  expect(said.calls).toEqual([])
  expect(everything()).toEqual(before)
  return (err as Error).message
}

// The first create makes the folders all of them share, and loads what a create needs
beforeAll(async () => { await create('first', undefined) }, 60_000)
beforeEach(() => {
  said.calls.length = 0; said.looks.length = 0; said.volumes.length = 0
  Object.assign(said, { mountinfo: HARD, fails: '', desktop: false, stack: true, gateway: 'active' })
  vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/srv/p9m/x,/data')
})
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('a create with host folders', { timeout: 30_000 }, () => {
  it.each(['gvisor', 'sysbox', 'sysbox-vm', 'kata', 'qemu'])('%s: each is in its compose file, as one added later is', async runtime => {
    const mounts = [FOLDER, { host: '/data', target: '/mnt/data', readonly: true }]
    const raw = `all${['gvisor', 'sysbox', 'sysbox-vm', 'kata', 'qemu'].indexOf(runtime)}`
    await create(raw, mounts, { runtime })
    const text = fileOf(raw)
    expect(readMounts(text)).toEqual(mounts)
    const doc = yaml.load(text) as { services: { sandbox: { volumes: Array<{ source?: string; target?: string }> } }; volumes: Record<string, unknown> }
    const at = runtime === 'qemu' ? '/vm/rootfs' : ''
    const [work, data] = [`${at}/mnt/workspace`, `${at}/mnt/data`].map(t => doc.services.sandbox.volumes.find(v => v.target === t)!)
    expect(work).toMatchObject({ type: 'volume', read_only: false, volume: { subpath: "Éva's shop", nocopy: true } })
    expect(data).toMatchObject({ type: 'volume', read_only: true, volume: { nocopy: true } })
    expect([work, data].map(v => doc.volumes[v.source!])).toEqual(['/srv/shared', '/data'].map(r => ({ external: true, name: hostRootVolume('p9m', r) })))
    expect(said.calls).toEqual(['compose up'])
  })
  it('none asked for: nothing looked at', async () => {
    await create('none', undefined)
    await create('empty', [])
    expect([said.looks, said.volumes, readMounts(fileOf('none')), readMounts(fileOf('empty'))]).toEqual([[], [], [], []])
  })

  it('a disk limit of its own: in its compose file before its first start, beside the folders; without one no label', async () => {
    await create('limited', [FOLDER], { disk: 50 * 1024 ** 3 })
    await create('unlimited', undefined)
    const labels = (raw: string) => (yaml.load(fileOf(raw)) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels
    expect([labels('limited')['p9m.disk_limit'], readMounts(fileOf('limited')), labels('unlimited')['p9m.disk_limit']]).toEqual(['51200m', [FOLDER], undefined])
  })

  it('outside the roots: refused, and nothing is made: no folder, no volume', async () => {
    expect(await refused('out', [{ ...FOLDER, host: '/etc' }])).toMatch(/is not under HOST_MOUNT_ROOTS/)
    expect(await refused('beside', [FOLDER, { ...FOLDER, host: '/srv/shared2', target: '/mnt/b' }])).toMatch(/is not under/)
    vi.stubEnv('HOST_MOUNT_ROOTS', '')
    expect(await refused('off', [FOLDER])).toMatch(/is not under/)
    expect([said.looks, said.volumes]).toEqual([[], []])
  })
  it("Purgatorium's own folder, or a root that is not taken since it has to do with it: refused, not looked at", async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv')
    expect(await refused('own', [{ ...FOLDER, host: '/srv/p9m/data' }])).toMatch(/Purgatorium's own folder/)
    expect(await refused('wide', [FOLDER])).toMatch(/\/srv in HOST_MOUNT_ROOTS is not taken/)
    expect([said.looks, said.volumes]).toEqual([[], []])
  })
  it.each([
    ['a system folder', 'sysbox', '/etc/cron.d', /system directory/], ["its Docker's data", 'gvisor', '/var/lib/docker', /own mount/], ["over a folder of the guest's own", 'qemu', '/home', /own mount/],
  ])('%s (%s): refused, though the web let it through', async (_what, runtime, target, why) => {
    expect(await refused('target', [{ ...FOLDER, target }], { runtime })).toMatch(why)
  })
  it('read-write on a host mount without nosuid,nodev: refused; read-only there is taken; on Docker Desktop both are', async () => {
    said.mountinfo = PLAIN
    expect(await refused('plain', [FOLDER])).toMatch(/^A sandbox gets a read-write host folder only where the host mounts it nosuid,nodev/)
    await create('plain', [{ ...FOLDER, readonly: true }])
    said.desktop = true
    await create('desktop', [FOLDER])
    expect(said.calls).toEqual(['compose up', 'compose up'])
  })
  it('a folder that is not there, or with a disk below it: refused', async () => {
    said.fails = `docker: Error response from daemon: ${hostRootVolume('p9m', '/srv/shared')}: no such file or directory`
    expect(await refused('gone', [{ ...FOLDER, readonly: true }])).toMatch(/does not exist/)
    said.fails = ''
    said.mountinfo = [`700 699 8:1 /srv/shared /r rw - ext4 /dev/sda1 rw`, "701 700 8:1 /srv/shared/Éva's\\040shop /m ro,nosuid,nodev - ext4 /dev/sda1 rw", "703 700 8:17 / /r/Éva's\\040shop/disk ro,nosuid,nodev - ext4 /dev/sdb1 rw"].join('\n')
    expect(await refused('disk', [{ ...FOLDER, readonly: true }])).toMatch(/is a disk mounted below/)
  })
  it('Docker does not say which folders are its own: none is made', async () => {
    said.stack = false
    const before = everything()
    await expect(create('deaf', [FOLDER])).rejects.toThrow('Docker does not answer')
    expect(everything()).toEqual(before)
  })
  it('each folder is looked at once', async () => {
    await create('once', [FOLDER])
    expect(said.looks).toHaveLength(1)
  })
})

describe('a template that needs a host folder', { timeout: 30_000 }, () => {
  const stack = { template: 'workspace', innerStack: true }
  it('is not made without it, nor with one elsewhere', async () => {
    expect(await refused('lost', undefined, stack)).toMatch(/needs a host folder on \/mnt\/workspace/)
    expect(await refused('elsewhere', [{ ...FOLDER, target: '/mnt/other' }], stack)).toMatch(/needs a host folder on \/mnt\/workspace/)
  })
  it('with it: made with its stack; a restore, which makes no stack, comes without', async () => {
    await create('work', [FOLDER], stack)
    expect(said.calls).toEqual(['compose up', 'inner up'])
    await create('back', undefined, { template: 'workspace' })
  })
})
