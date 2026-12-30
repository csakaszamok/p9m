import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// The real create on a real folder, Docker and compose faked: what it asks of them, in what order, and what it writes
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-made-')).replace(/\\/g, '/')
for (const [k, v] of Object.entries({ SANDBOXES_DIR: `${root}/sb`, DEFAULT_TEMPLATE: 'empty', DEFAULT_RUNTIME: 'sysbox', HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EXECUTOR_DATA_DIR: `${root}/data`, SANDBOX_SUBNET_POOL: '10.99.0.0/24' })) vi.stubEnv(k, v)
const calls = vi.hoisted(() => [] as string[])
const said = vi.hoisted(() => (what: string, answer?: (...a: never[]) => unknown) => async (...a: unknown[]) => { calls.push(what); return answer?.(...a as never[]) })
const taken = vi.hoisted(() => ({ list: [] as Array<{ name: string }> }))
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ listNetworks: async () => [], listContainers: async () => [], info: async () => ({}), getContainer: () => ({ inspect: async () => ({ Mounts: [], NetworkSettings: { Networks: {} }, Config: { Labels: {} } }) }) }) }))
vi.mock('../../../services/docker', async orig => ({ ...(await orig<object>()),
  listManagedContainers: said('list containers', () => taken.list), resolveHostSandboxesDir: said('host folder', () => '/host/opt/sandboxes'), engineApiVersion: said('engine version', () => '1.48'),
  restartIfRunning: vi.fn(async () => {}), dockerSubnets: said('list networks', () => []), execRun: vi.fn(), getSandboxState: async () => null, listedSandboxState: async () => null, projectContainers: async () => [],
}))
vi.mock('../../../services/compose', async orig => ({ ...(await orig<object>()),
  composeUp: said('compose up', (file: string, _pull: unknown, _sh: unknown, o: UpOptions) => { atUp = files(path.posix.dirname(file)); askedUp = o }), composeUpInner: said('inner compose up', () => 1), startUnderWay: () => false,
  composeStop: vi.fn(), composeStart: vi.fn(), composeDown: vi.fn(),
}))
vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: said('stack', () => 'p9m'), ownStack: async () => 'p9m' }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()),
  ensureBase: said('base', () => ({ ref: 'x', key: 'k', shift: { uid: 165536, gid: 165536 }, mountpoint: '/b' })), makeSystem: said('system folders', () => ({ system_base: '/b', system_dir: '/s' })), removeSystemVolume: vi.fn(async () => {}) }))
vi.mock('../../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatusSettled: said('egress', () => 'active') }))

import type { UpOptions } from '../../../services/compose'
const { sandboxOps } = await import('../../../services/executor/sandboxOps')
const { announcedForTests } = await import('../../../services/executor/events')

type Files = Record<string, string>
let atUp: Files = {}, askedUp: UpOptions | undefined
/** Every file with its text, what is random or of now named only */
function files(dir: string, below = ''): Files {
  return Object.fromEntries(fs.readdirSync(`${dir}/${below}`, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap(e => {
    const at = `${below}${e.name}`
    if (e.isDirectory()) return [[`${at}/`, ''], ...Object.entries(files(dir, `${at}/`))]
    return [[at, fs.readFileSync(`${dir}/${at}`, 'utf8')
      .replace(/-----BEGIN ([A-Z ]+)-----[\s\S]+?-----END \1-----/g, '<$1>')
      .replace(/^(ssh-ed25519) AAAA\S+( p9m\S*)?$/gm, (l, t) => l.includes(EXTRA) || l.includes(OWNERS) ? l : `${t} <generated>`)
      .replace(/\$2[aby]\$\d\d(\$|\$\$)[./A-Za-z0-9]{53}/g, '<bcrypt>').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>').replace(/\b[0-9a-f]{32,64}\b/g, '<hex>')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<time>')]]
  }))
}
const EXTRA = 'AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa', OWNERS = 'AAAAC3NzaC1lZDI1NTE5AAAAIIIMj0mJtT4bkI4VbHy8k2nQxT5b1Y3n9oXbq7Yw0abc'
// As it was before the create was split (2026-12-23); that every byte was the same was compared then, but what is in the
// compose file is the runtime's, and changes with it
const CERTS = ['certs/', ...['client', 'server'].flatMap(d => [`certs/${d}/`, ...['ca', 'cert', 'key'].map(f => `certs/${d}/${f}.pem`)]), 'daemon.json', 'inner/']
const FILES = ['authorized_keys', 'docker-compose.yml', 'egress.json', 'envoy.yaml', 'extras.json', 'frps.toml', 'incarnation', 'instance-name', 'registry.hash', 'ssh-extra-keys', 'ssh-host-keys/', 'ssh-key', 'ssh-key.pub']
const RECORDED: Record<string, { files: string[]; between?: string[]; after?: string[] }> = {
  sysbox: { files: [...CERTS, 'inner/docker-compose.yml'], between: ['engine version'], after: ['inner compose up'] },
  'sysbox-vm': { files: ['ports/', 'ports/p9m.toml', 'ports.json'], between: ['base', 'system folders'] },
  kata: { files: [...CERTS, 'Corefile'] }, qemu: { files: CERTS },
}
beforeEach(() => { calls.length = 0; taken.list = [] })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('an ordinary create', () => {
  it.each([['sysbox', 'starter', true], ['sysbox-vm', 'empty', false], ['kata', 'empty', false], ['qemu', 'empty', false]])(
    '%s, %s: the same calls in the same order, and the same files, as recorded before it was split', async (runtime, template, innerStack) => {
      const raw = `made${runtime.replace('-', '')}`
      const made = await sandboxOps.createSandbox({ rawName: raw, owner: 'ann$@x.test', innerStack, template, runtime, ownerKeys: [`ssh-ed25519 ${OWNERS} ann`], sshKeys: [`ssh-ed25519 ${EXTRA} extra`], limits: { cpus: 1, memory: 2 ** 31 } })
      const dir = `${root}/sb/ann_@x.test/p9m-${raw}`
      const now = files(dir), was = RECORDED[runtime]
      expect(calls).toEqual(['list containers', 'host folder', 'stack', 'egress', 'list networks', ...was.between ?? [], 'list networks', 'compose up', ...was.after ?? []])
      expect(Object.keys(now).sort()).toEqual([...FILES, ...was.files].sort())
      // Whoever waits for it gets its answer before socat has started; a starter stack pulls its images through socat
      expect(askedUp).toMatchObject({ beforeSocat: !innerStack, made: expect.any(Function), lap: expect.any(Function) })
      // All of it before its containers start, the owner's part too
      expect(atUp).toEqual(Object.fromEntries(Object.entries(now).filter(([f]) => f !== 'extras.json')))
      expect(now).toMatchObject({
        authorized_keys: `ssh-ed25519 ${OWNERS} ann\nssh-ed25519 ${EXTRA} extra\nssh-ed25519 <generated>\n`, 'ssh-extra-keys': `ssh-ed25519 ${EXTRA} extra\n`,
        'ssh-key': '<OPENSSH PRIVATE KEY>\n', 'ssh-key.pub': 'ssh-ed25519 <generated>\n', 'registry.hash': '<hex>:<hex>', incarnation: '<uuid>\n', 'extras.json': '{}', 'instance-name': raw,
      })
      expect(Object.keys(made).sort()).toEqual(['ca_cert', 'client_cert', 'client_key', 'docker_host', ...(['kata', 'qemu'].includes(runtime) ? ['docker_starting'] : []), 'expected', 'extras', 'name', 'registry_password', 'registry_url', 'registry_username', 'run', 'ssh_private_key', 'tunnel'])
      expect(made.run.incarnation).toBe(fs.readFileSync(`${dir}/incarnation`, 'utf8').trim())
      expect((await announcedForTests(null)).filter(e => e.name === `p9m-${raw}`).map(e => e.kind)).toEqual(['sandbox.started'])
    }, 60_000)
})

describe('a create without a name', () => {
  const ARGS = { owner: 'ann@x.test', innerStack: false, template: 'empty', runtime: 'sysbox', ownerKeys: [] }
  const drawn: string[] = []
  const spied = (fail: number, code: string) => {
    drawn.length = 0
    const named = sandboxOps.createNamed.bind(sandboxOps)
    return vi.spyOn(sandboxOps, 'createNamed').mockImplementation(async a => {
      drawn.push(a.rawName)
      if (drawn.length <= fail) throw Object.assign(new Error('taken'), { code })
      return named(a)
    })
  }
  afterEach(() => { vi.restoreAllMocks() })
  it('one is drawn', async () => {
    const made = await sandboxOps.createSandbox(ARGS)
    expect(made.name).toMatch(/^p9m-[a-z0-9]{6,}$/)
    expect(fs.existsSync(`${root}/sb/ann@x.test/${made.name}/docker-compose.yml`)).toBe(true)
  }, 60_000)
  it.each(['NAME_TAKEN', 'CLEANING_UP', 'NAME_OWNED'])('%s twice, the third is made; three times: 503', async code => {
    spied(2, code)
    expect((await sandboxOps.createSandbox(ARGS)).name).toBe(`p9m-${drawn[2]}`)
    expect(new Set(drawn).size).toBe(3)
    vi.restoreAllMocks()
    spied(9, code)
    await expect(sandboxOps.createSandbox(ARGS)).rejects.toMatchObject({ status: 503, message: 'No free sandbox name was found' })
    expect(drawn).toHaveLength(3)
  }, 60_000)
  it('another failure is not tried again, and a given name is never replaced', async () => {
    spied(9, 'OTHER')
    await expect(sandboxOps.createSandbox(ARGS)).rejects.toThrow('taken')
    expect(drawn).toHaveLength(1)
    vi.restoreAllMocks(); spied(9, 'NAME_TAKEN')
    await expect(sandboxOps.createSandbox({ ...ARGS, rawName: 'mine' })).rejects.toThrow('taken')
    expect(drawn).toEqual(['mine'])
  })
  it('a name that a folder, a container or another create has says NAME_TAKEN', async () => {
    fs.mkdirSync(`${root}/sb/bob@x.test/p9m-bobs`, { recursive: true })
    await expect(sandboxOps.createSandbox({ ...ARGS, rawName: 'bobs' })).rejects.toMatchObject({ code: 'NAME_TAKEN' })
    await expect(sandboxOps.createSandbox({ ...ARGS, rawName: 'bobs-x' })).rejects.toMatchObject({ code: 'NAME_TAKEN' })
    taken.list = [{ name: 'p9m-left' }]
    await expect(sandboxOps.createSandbox({ ...ARGS, rawName: 'left' })).rejects.toMatchObject({ code: 'NAME_TAKEN' })
    taken.list = []
    const both = await Promise.allSettled([1, 2].map(() => sandboxOps.createSandbox({ ...ARGS, rawName: 'twice' })))
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(both.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'NAME_TAKEN' } })
  }, 60_000)
})
