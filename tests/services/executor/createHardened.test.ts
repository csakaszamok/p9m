import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import yaml from 'js-yaml'

// The real create on a real folder, with runtime files that mount a folder of HOST_MOUNT_ROOTS themselves; Docker and
// compose faked
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-hard-')).replace(/\\/g, '/')
for (const [k, v] of Object.entries({ SANDBOXES_DIR: `${root}/sb`, DEFAULT_TEMPLATE: 'empty', HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: `${root}/runtimes`, EXECUTOR_DATA_DIR: `${root}/data`, SANDBOX_SUBNET_POOL: '10.99.0.0/24' })) vi.stubEnv(k, v)
const said = vi.hoisted(() => ({ calls: [] as string[], looks: [] as string[][], mountinfo: '', desktop: false }))
/** The throw-away container that looks at a folder */
vi.mock('node:child_process', async orig => {
  const real = await orig<typeof import('node:child_process')>()
  const execFile = ((...a: unknown[]) => (real.execFile as (...a: unknown[]) => unknown)(...a)) as unknown as Record<symbol, unknown>
  execFile[promisify.custom] = async (file: string, args: string[], o: object) => {
    if (file !== 'docker' || !args.includes('p9m.helper=mount-options')) return (real.execFile as unknown as Record<symbol, (...a: unknown[]) => unknown>)[promisify.custom](file, args, o)
    said.looks.push(args)
    return { stdout: said.mountinfo, stderr: '' }
  }
  return { ...real, execFile }
})
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ listNetworks: async () => [], listContainers: async () => [], info: async () => ({}), getVolume: () => ({ inspect: async () => ({}) }), getContainer: () => ({ inspect: async () => ({ Mounts: [], NetworkSettings: { Networks: {} }, Config: { Labels: {} } }) }) }) }))
vi.mock('../../../services/docker', async orig => ({ ...(await orig<object>()),
  listManagedContainers: async () => [], resolveHostSandboxesDir: async () => '/host/opt/sandboxes', engineApiVersion: async () => '1.48',
  restartIfRunning: vi.fn(async () => {}), dockerSubnets: async () => [], execRun: vi.fn(), getSandboxState: async () => null, listedSandboxState: async () => null, projectContainers: async () => [],
}))
vi.mock('../../../services/compose', async orig => {
  const { configOf } = await import('../../helpers/composeBodies')
  return { ...(await orig<object>()),
    composeConfig: async (text: string, dir: string) => { said.calls.push('config'); return configOf(text, path.basename(dir)) },
    composeUp: async () => { said.calls.push('compose up') }, composeUpInner: async () => 1, startUnderWay: () => false, composeStop: vi.fn(), composeStart: vi.fn(), composeDown: vi.fn(),
  }
})
vi.mock('../../../services/qemuHost', async orig => ({ ...(await orig<object>()), onDockerDesktop: async () => said.desktop }))
vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: async () => 'p9m', ownStack: async () => 'p9m', ownFolders: async () => [{ path: '/srv/p9m', what: 'its own' }] }))
vi.mock('../../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatusSettled: async () => 'active' }))

const { sandboxOps } = await import('../../../services/executor/sandboxOps')
const { hostRootVolume } = await import('../../../services/dockerFilter/volumeNames')
const { MountError } = await import('../../../services/hostMounts')

type Service = { volumes?: unknown[] }
type Doc = { docker_compose: { services: Record<string, Service>; volumes?: Record<string, unknown> } }
const SYSBOX = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'runtimes', 'sysbox.yaml'), 'utf8')
const OTHER = Object.keys((yaml.load(SYSBOX) as Doc).docker_compose.services).find(s => s !== 'sandbox')!
fs.mkdirSync(`${root}/runtimes`)
/** A runtime file named `name`, which mounts in that service: the root's volume (subpath below it), or a bind */
function runtime(name: string, service: string, mount: { readonly?: boolean; subpath?: string; bind?: string }): void {
  const doc = yaml.load(SYSBOX) as Doc
  const at = { target: '/mnt/host', ...(mount.readonly ? { read_only: true } : {}) }
  if (!mount.bind) doc.docker_compose.volumes = { ...doc.docker_compose.volumes, hostfolder: { external: true, name: hostRootVolume('p9m', '/srv/shared') } }
  ;(doc.docker_compose.services[service].volumes ??= []).push(mount.bind ? { type: 'bind', source: mount.bind, ...at }
    : { type: 'volume', source: 'hostfolder', ...at, volume: { nocopy: true, ...(mount.subpath ? { subpath: mount.subpath } : {}) } })
  fs.writeFileSync(`${root}/runtimes/${name}.yaml`, yaml.dump(doc, { lineWidth: -1 }))
}
const info = (options: string, below = '') => `701 700 8:1 /srv/shared /m ${options} - ext4 /dev/sda1 rw${below && `\n702 701 8:17 / /m/disk ${below} - ext4 /dev/sdb1 rw`}`
const PLAIN = info('ro,relatime'), HARD = info('ro,nosuid,nodev,relatime')
const create = (rawName: string, name: string) => sandboxOps.createSandbox({ rawName, owner: 'ann@x.test', innerStack: false, template: 'empty', runtime: name, ownerKeys: [] })
const dirOf = (raw: string) => `${root}/sb/ann_x.test/p9m-${raw}`
const made = (raw: string) => fs.readdirSync(`${root}/sb`, { recursive: true }).some(f => String(f).endsWith(`p9m-${raw}`)) || fs.existsSync(dirOf(raw))

beforeEach(() => { said.calls.length = 0; said.looks.length = 0; said.mountinfo = PLAIN; said.desktop = false; vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared') })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('a create whose runtime file mounts a host folder itself', () => {
  it.each([
    ['read-write in the sandbox service', 'sandbox', {}],
    ['read-write in another service', OTHER, {}],
    ['a folder below the root', OTHER, { subpath: 'team' }],
    ['a bind under a root', 'sandbox', { bind: '/srv/shared/team' }],
  ] as const)('%s, on a plain mount: refused, and nothing is left', async (_what, service, mount) => {
    runtime('mine', service, mount)
    const err = await create('refused', 'mine').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(MountError)
    expect((err as Error).message).toMatch(/^A sandbox gets a read-write host folder only where the host mounts it nosuid,nodev/)
    expect((err as { status: number }).status).toBe(400)
    expect(said.calls).not.toContain('compose up')
    expect(made('refused')).toBe(false)
  })
  it('a bind of a folder below a root with a disk in it: refused, as the bind brings the disk along', async () => {
    runtime('mine', 'sandbox', { bind: '/srv/shared/team' })
    said.mountinfo = ['700 699 8:1 /srv/shared /r rw - ext4 /dev/sda1 rw', '701 700 8:1 /srv/shared/team /m ro,nosuid,nodev - ext4 /dev/sda1 rw', '703 700 8:17 / /r/team/disk ro,relatime - ext4 /dev/sdb1 rw'].join('\n')
    const err = (await create('bound', 'mine').catch((e: unknown) => e)) as Error
    expect(err.message).toContain('/srv/shared/team/disk is a disk mounted below /srv/shared/team')
    // Mounting it otherwise on the host would not help here
    expect(err.message).toContain('mount it read-only, or name /srv/shared/team in HOST_MOUNT_ROOTS instead of /srv/shared')
    expect(err.message).not.toContain('mount it so on the host')
    expect(made('bound')).toBe(false)
  })
  it('a root inside another one: the folder is looked at from the wider one, and from the narrower one when the wider one is not taken', async () => {
    runtime('mine', 'sandbox', { bind: '/srv/shared/team/x' })
    said.mountinfo = HARD
    for (const [roots, from] of [['/data,/srv/shared/team,/srv/shared', '/srv/shared'], ['/srv,/srv/shared/team', '/srv/shared/team']]) {
      vi.stubEnv('HOST_MOUNT_ROOTS', roots); said.looks.length = 0
      await create(`nested${from.split('/').length}`, 'mine')
      expect(said.looks).toHaveLength(1)
      expect(said.looks[0].filter(a => a.includes('src=')).map(a => /src=([^,]+)/.exec(a)![1])).toEqual([hostRootVolume('p9m', from), hostRootVolume('p9m', from)])
    }
  })
  it('a whole root with a disk below that lacks the options: refused, the disk named', async () => {
    runtime('mine', 'sandbox', {})
    said.mountinfo = info('ro,nosuid,nodev', 'ro,relatime')
    await expect(create('disk', 'mine')).rejects.toThrow('/srv/shared/disk is not')
    expect(made('disk')).toBe(false)
  })
  it('the same name can be made after a refusal, once the mount is so', async () => {
    runtime('mine', 'sandbox', {})
    await expect(create('again', 'mine')).rejects.toThrow(/nosuid,nodev/)
    said.mountinfo = HARD
    await create('again', 'mine')
    expect(said.calls).toContain('compose up')
  })
  it.each(['sandbox', OTHER])('read-only in %s: made, nothing looked at', async service => {
    runtime('mine', service, { readonly: true })
    await create(`ro${service.replace(/\W/g, '')}`, 'mine')
    expect(said.calls).toContain('compose up')
    expect(said.looks).toEqual([])
  })
  it('on Docker Desktop: made', async () => {
    runtime('mine', 'sandbox', {})
    said.desktop = true
    await create('desktop', 'mine')
    expect(said.calls).toContain('compose up')
    expect(said.looks).toEqual([])
  })
  it('HOST_MOUNT_ROOTS empty: compose is not asked, no helper container', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '')
    runtime('mine', 'sandbox', {})
    await create('noroots', 'mine')
    expect(said.calls).toEqual(['compose up'])
    expect(said.looks).toEqual([])
  })
})
