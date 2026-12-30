import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn().mockReturnValue('container-abc\n')
  }
}))

vi.mock('../../services/sleepSettings', () => ({ composeDeepSleepAfter: vi.fn() }))
vi.mock('../../services/sandboxPaths', async orig => ({ ...(await orig<typeof import('../../services/sandboxPaths')>()), sandboxParent: () => '/opt/sandboxes/admin' }))
vi.mock('../../services/lastRunning', () => ({ asleepSinceIn: (dir: string, createdAt: string) => `${dir} ${createdAt}` }))

vi.mock('dockerode', async () => {
  const { EventEmitter } = await import('node:events')
  const mockContainer = {
    id: 'abc123',
    exec: vi.fn(async () => {
      const stream = new EventEmitter() as import('node:events').EventEmitter & { end: () => void; destroy: () => void }
      stream.end = () => {}
      stream.destroy = () => {}
      setImmediate(() => stream.emit('end'))
      return { start: vi.fn(async () => stream), resize: vi.fn(async () => {}), inspect: vi.fn(async () => ({ ExitCode: 0 })) }
    }),
    inspect: vi.fn().mockResolvedValue({
      Id: 'abc123',
      State: { Status: 'running', FinishedAt: '0001-01-01T00:00:00Z' },
      Config: { Labels: { 'p9m.deep_sleep_after': '7d' } },
      NetworkSettings: { Networks: { default: { NetworkID: 'net-a' }, 'traefik-net': { NetworkID: 'net-b' } } },
      Mounts: [{ Destination: '/opt/sandboxes', Source: '/auto/detected/sandboxes' }]
    })
  }
  return {
    // A function, not an arrow: `new Dockerode()` constructs it. One client, kept for the tests to steer
    default: vi.fn().mockImplementation(function () { return (globalThis as { __docker?: unknown }).__docker ??= {
      getContainer: vi.fn().mockReturnValue(mockContainer),
      modem: { demuxStream: vi.fn() },
      listNetworks: vi.fn(async () => (globalThis as { __networks?: string[] }).__networks!.map(Id => ({ Id }))),
      listContainers: vi.fn().mockResolvedValue([
        {
          Id: 'abc123',
          Names: ['/p9m-user1'],
          Ports: [{ PrivatePort: 2376, PublicPort: 32001, Type: 'tcp', IP: '0.0.0.0' }],
          Labels: { 'p9m.managed': 'true', 'p9m.template': 'dind-standard', 'p9m.created_at': '2026-01-01T00:00:00.000Z' },
          State: 'running'
        }
      ])
    } })
  }
})

import fs from 'node:fs'
import {
  getContainerStatus,
  getContainerIdByName,
  resolveHostSandboxesDir,
  _resetHostSandboxesDirCache,
  listedSandboxState,
  listManagedContainers,
  getSandboxState,
  projectContainers,
  dockerSubnets,
  execRun,
  archiveOf,
  putArchiveTo,
  openShell,
  execPrefixOf,
} from '../../services/docker'
import { composeDeepSleepAfter } from '../../services/sleepSettings'
import Dockerode from 'dockerode'

(globalThis as { __networks?: string[] }).__networks = ['net-a', 'net-b']

describe('getSandboxState', () => {
  // The network list is shared for 2 s (a list asks for many sandboxes' states at once)
  it('flags a container attached to a network that no longer exists, once the shared list is 2 s old', async () => {
    const net = globalThis as { __networks?: string[] }
    net.__networks = ['net-a', 'net-b']
    expect((await getSandboxState('p9m-user1'))?.staleNetwork).toBe(false)
    net.__networks = ['net-a', 'net-c']
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2_500)
    try { expect((await getSandboxState('p9m-user1'))?.staleNetwork).toBe(true) } finally { now.mockRestore() }
  })

  // Stale takes the sandbox down (deep sleep): a network missing from the shared list is looked up afresh first
  it('does not call a network created since the shared list stale', async () => {
    const net = globalThis as { __networks?: string[] }
    net.__networks = ['net-a']
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000)
    try {
      expect((await getSandboxState('p9m-user1'))?.staleNetwork).toBe(true)
      net.__networks = ['net-a', 'net-b']
      expect((await getSandboxState('p9m-user1'))?.staleNetwork).toBe(false)
    } finally { now.mockRestore() }
  })

  it('takes deep_sleep_after from the compose file, falling back to the container label', async () => {
    vi.mocked(composeDeepSleepAfter).mockReturnValueOnce('14d')
    expect((await getSandboxState('p9m-user1'))?.deepSleepAfter).toBe('14d')
    vi.mocked(composeDeepSleepAfter).mockReturnValueOnce(undefined)
    expect((await getSandboxState('p9m-user1'))?.deepSleepAfter).toBe('7d')
  })
})

describe('getSandboxState: a container made anew while asleep', () => {
  const inspected = (status: string) => vi.mocked(new Dockerode().getContainer('x').inspect).mockResolvedValueOnce({
    Id: 'abc123', Created: 'made', State: { Status: status, FinishedAt: '0001-01-01T00:00:00Z' }, Config: { Labels: {} }, NetworkSettings: { Networks: {} }
  } as unknown as Dockerode.ContainerInspectInfo)
  it('says since when the sandbox sleeps, as noted for that container; any other has its own stop time', async () => {
    inspected('created')
    expect((await getSandboxState('p9m-user1'))?.asleepSince).toBe('/opt/sandboxes/admin/p9m-user1 made')
    inspected('exited')
    expect((await getSandboxState('p9m-user1'))?.asleepSince).toBeUndefined()
  })
})

describe('docker service', () => {
  it('getContainerStatus returns status string', async () => {
    expect(await getContainerStatus('abc123')).toBe('running')
  })

  it('getContainerIdByName returns container id', async () => {
    expect(await getContainerIdByName('p9m-user1')).toBe('abc123')
  })

  it('listManagedContainers lists p9m.* sandboxes', async () => {
    const list = await listManagedContainers({ fresh: true })
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('p9m-user1')
    expect(list[0].template).toBe('dind-standard')
    expect(list[0].runtime).toBe('') // created before runtimes existed: no p9m.runtime label
    expect(list[0].compose).toBe('template') // no p9m.compose label: built from its template
    expect(list[0].ssh).toBe(false) // no p9m.ssh label: created before SSH
    expect(list[0].owner).toBe('admin')
    expect(list[0].status).toBe('running')
    expect(list[0].start_error).toBeUndefined()
    // Unstamped: Docker and labels. Not as `apps`: the details' apps is its list of app links
    expect(list[0].docker).toBe(true)
    expect(list[0].app_source).toBe('labels')
    expect(list[0]).not.toHaveProperty('apps')
  })

  it('listManagedContainers reads a VM sandbox\'s stamp', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    d.listContainers.mockResolvedValueOnce([{ Id: 'vm1', Names: ['/p9m-vm'], Labels: { 'p9m.managed': 'true', 'p9m.docker': 'false', 'p9m.apps': 'declared' }, State: 'running', Status: 'Up 1 minute' }])
    const [vm] = await listManagedContainers({ fresh: true })
    expect([vm.docker, vm.app_source]).toEqual([false, 'declared'])
    expect(vm).not.toHaveProperty('apps')
  })

  it("projectContainers: every container of the project by compose's label, the failed start of each; Docker's error thrown, never []", async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const inspect = d.getContainer().inspect
    d.listContainers.mockClear()
    d.listContainers.mockResolvedValueOnce([
      { Id: 's', Labels: { 'com.docker.compose.service': 'sandbox' }, State: 'exited' },
      { Id: 'g', Labels: { 'com.docker.compose.service': 'egress' }, State: 'running' },
      { Id: 'f', Labels: { 'com.docker.compose.service': 'frps' }, State: 'exited' },
    ])
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', Error: 'no route' } }).mockResolvedValueOnce({ State: { Status: 'exited', Error: 'no file' } })
    expect(await projectContainers('p9m-a')).toEqual([{ service: 'sandbox', state: 'exited', error: 'no route' }, { service: 'egress', state: 'running', error: '' }, { service: 'frps', state: 'exited', error: 'no file' }])
    expect(d.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['com.docker.compose.project=p9m-a'] } })
    d.listContainers.mockRejectedValueOnce(new Error('connect ENOENT'))
    await expect(projectContainers('p9m-a')).rejects.toThrow('connect ENOENT')
  })

  it('listManagedContainers tells a sandbox that cannot start from an asleep one', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const exited = { Id: 'abc123', Names: ['/p9m-user1'], Labels: { 'p9m.managed': 'true' }, State: 'exited', Status: 'Exited (128) 2 seconds ago' }
    const inspect = d.getContainer().inspect

    d.listContainers.mockResolvedValueOnce([exited])
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', Error: 'error mounting "daemon.json": not a directory' } })
    expect((await listManagedContainers({ fresh: true }))[0].start_error).toBe('error mounting "daemon.json": not a directory')

    // Started again and stopped: a new status text, asked again
    const again = { ...exited, Status: 'Exited (0) 1 second ago' }
    d.listContainers.mockResolvedValueOnce([again])
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', Error: '' } })
    expect((await listManagedContainers({ fresh: true }))[0].start_error).toBeUndefined()

    d.listContainers.mockResolvedValueOnce([{ ...exited, Status: 'Exited (128) 1 second ago' }])
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', Error: 'unknown or invalid runtime name: gvisor' } })
    expect((await listManagedContainers({ fresh: true }))[0].start_error).toMatch(/^gVisor is not registered with Docker/)
  })

  it('listedSandboxState inspects a listed container again only when its status text changed', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const inspect = d.getContainer().inspect
    const up = { Id: 'run1', Names: ['/p9m-listed'], Labels: { 'p9m.managed': 'true' }, State: 'running', Status: 'Up 5 minutes' }
    const list = (c: object) => d.listContainers.mockResolvedValueOnce([c])

    list(up)
    await listManagedContainers({ fresh: true })
    inspect.mockClear()
    expect((await listedSandboxState('p9m-listed'))?.status).toBe('running')
    expect((await listedSandboxState('p9m-listed'))?.status).toBe('running')
    expect(inspect).toHaveBeenCalledTimes(1)

    // Stopped since: listed with a new status text, so inspected again
    list({ ...up, State: 'exited', Status: 'Exited (0) 1 second ago' })
    await listManagedContainers({ fresh: true }) // asks its start error (the list's own inspect)
    inspect.mockClear()
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', FinishedAt: '2026-10-24T12:00:00Z' }, Config: { Labels: {} } })
    expect((await listedSandboxState('p9m-listed'))?.status).toBe('exited')
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it('listedSandboxState does not ask Docker for a sandbox a list just made did not show (deep sleep)', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const inspect = d.getContainer().inspect
    d.listContainers.mockResolvedValueOnce([])
    await listManagedContainers({ fresh: true })
    inspect.mockClear()
    expect(await listedSandboxState('p9m-deep')).toBeNull()
    expect(inspect).not.toHaveBeenCalled()
  })

  it('listedSandboxState asks Docker each time when no list was made just now', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const inspect = d.getContainer().inspect
    const up = { Id: 'run2', Names: ['/p9m-old'], Labels: { 'p9m.managed': 'true' }, State: 'running', Status: 'Up 2 hours' }
    d.listContainers.mockResolvedValueOnce([up])
    await listManagedContainers({ fresh: true })
    inspect.mockClear()
    const later = Date.now() + 6000
    const now = vi.spyOn(Date, 'now').mockReturnValue(later)
    try {
      await listedSandboxState('p9m-old')
      await listedSandboxState('p9m-old')
      expect(inspect).toHaveBeenCalledTimes(2)
    } finally { now.mockRestore() }
  })

  it('listManagedContainers does not ask an asleep sandbox again while its status is the same', async () => {
    const d = (globalThis as { __docker?: any }).__docker
    const exited = { Id: 'def456', Names: ['/p9m-asleep'], Labels: { 'p9m.managed': 'true' }, State: 'exited', Status: 'Exited (0) 5 minutes ago' }
    const inspect = d.getContainer().inspect
    inspect.mockClear()

    d.listContainers.mockResolvedValueOnce([exited])
    inspect.mockResolvedValueOnce({ State: { Status: 'exited', Error: 'no such network' } })
    expect((await listManagedContainers({ fresh: true }))[0].start_error).toBe('no such network')

    d.listContainers.mockResolvedValueOnce([exited])
    expect((await listManagedContainers({ fresh: true }))[0].start_error).toBe('no such network')
    expect(inspect).toHaveBeenCalledTimes(1)
  })

})

// The subnets Docker's networks already use: a sandbox's own /28 must not overlap one
describe('dockerSubnets', () => {
  it("lists every network's IPAM subnets, skipping a network without IPAM config", async () => {
    const listNetworks = new (vi.mocked(Dockerode))().listNetworks as ReturnType<typeof vi.fn>
    listNetworks.mockResolvedValueOnce([{ IPAM: { Config: [{ Subnet: '172.18.0.0/16' }] } }, { IPAM: null }])
    expect(await dockerSubnets()).toEqual(['172.18.0.0/16'])
  })
})

describe('resolveHostSandboxesDir', () => {
  const saved = { users: process.env.HOST_USERS_DIR, sandboxes: process.env.HOST_SANDBOXES_DIR }
  const inspect = () => new (vi.mocked(Dockerode))().getContainer('x').inspect as ReturnType<typeof vi.fn>
  beforeEach(() => { _resetHostSandboxesDirCache(); delete process.env.HOST_USERS_DIR; delete process.env.HOST_SANDBOXES_DIR })
  afterEach(() => {
    _resetHostSandboxesDirCache()
    for (const [k, v] of [['HOST_USERS_DIR', saved.users], ['HOST_SANDBOXES_DIR', saved.sandboxes]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  })

  it('HOST_SANDBOXES_DIR first, with forward slashes and no trailing slash', async () => {
    process.env.HOST_SANDBOXES_DIR = 'C:\\x\\opt\\sandboxes\\'
    process.env.HOST_USERS_DIR = '/elsewhere/opt/users'
    expect(await resolveHostSandboxesDir()).toBe('C:/x/opt/sandboxes')
  })
  it("then the source of p9m's own mount on /opt/sandboxes", async () => {
    process.env.HOST_USERS_DIR = '/elsewhere/opt/users'
    expect(await resolveHostSandboxesDir()).toBe('/auto/detected/sandboxes')
  })
  it('ignores HOST_USERS_DIR (the former opt/users)', async () => {
    inspect().mockResolvedValueOnce({ Mounts: [] })
    process.env.HOST_USERS_DIR = 'D:\\srv\\p9m\\opt\\users'
    expect(await resolveHostSandboxesDir()).toBe('/opt/sandboxes')
  })
  // A hostname that is not the container's ID (a recreated container): every new sandbox was mounted under a guess
  it("inspects p9m's own container by the ID its mounts name, not by its hostname", async () => {
    const id = 'b0d5f9d74d0cce3ae3bbdd5247c10a2aefd5532b446b50ba82e26a46cd7f18b7'
    vi.mocked(fs.readFileSync).mockImplementation(((p: string) => String(p) === '/proc/self/mountinfo'
      ? `629 612 8:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/sda1 rw\n`
      : 'a8d92c8e37b7\n') as never)
    const getContainer = new (vi.mocked(Dockerode))().getContainer as ReturnType<typeof vi.fn>
    getContainer.mockClear()
    try {
      expect(await resolveHostSandboxesDir()).toBe('/auto/detected/sandboxes')
      expect(getContainer).toHaveBeenCalledWith(id)
    } finally { vi.mocked(fs.readFileSync).mockReturnValue('container-abc\n' as never) }
  })
  it('else /opt/sandboxes (cannot tell)', async () => {
    inspect().mockResolvedValueOnce({ Mounts: [] })
    expect(await resolveHostSandboxesDir()).toBe('/opt/sandboxes')
  })
})

describe('execs into a sandbox with a p9m.exec label', () => {
  const container = () => new (vi.mocked(Dockerode))().getContainer('x') as unknown as { inspect: ReturnType<typeof vi.fn>; exec: ReturnType<typeof vi.fn> }
  const info = (labels: Record<string, string>, Id = 'abc123') => ({ Id, State: { Status: 'running' }, Config: { Labels: labels } })
  const sent = () => container().exec.mock.calls.map(c => (c[0] as { Cmd: string[] }).Cmd)
  // Each test names its own sandbox: the label is cached by name
  let n = 0
  const sandbox = () => `p9m-qemu-${++n}`

  beforeEach(() => { container().exec.mockClear() })

  const cases: [string, (name: string) => Promise<unknown>][] = [
    ['execRun', name => execRun(name, ['ls', '-la'])],
    ['archiveOf', async name => { for await (const _ of await archiveOf(name, '/root/a')) void _ }],
    ['putArchiveTo', name => putArchiveTo(name, '/root', Buffer.alloc(0))],
    ['openShell', name => openShell(name, 80, 24)],
  ]
  for (const [what, run] of cases) {
    it(`${what} goes through the prefix`, async () => {
      container().inspect.mockResolvedValue(info({ 'p9m.exec': 'p9m-vm-exec' }))
      await run(sandbox()).catch(() => {})
      expect(sent().length).toBeGreaterThan(0)
      for (const cmd of sent()) expect(cmd[0]).toBe('p9m-vm-exec')
    })
    it(`${what} runs in the container without the label`, async () => {
      container().inspect.mockResolvedValue(info({}))
      await run(sandbox()).catch(() => {})
      expect(sent().length).toBeGreaterThan(0)
      for (const cmd of sent()) expect(cmd[0]).not.toBe('p9m-vm-exec')
    })
  }

  it('the shell ends its process group in the guest, too', async () => {
    container().inspect.mockResolvedValue(info({ 'p9m.exec': 'p9m-vm-exec' }))
    const shell = await openShell(sandbox(), 80, 24)
    container().exec.mockClear()
    container().exec.mockResolvedValueOnce({ start: vi.fn(async () => {}) })
    await shell.kill()
    expect(sent()).toHaveLength(1)
    expect(sent()[0].slice(0, 2)).toEqual(['p9m-vm-exec', '--'])
    expect(sent()[0].join(' ')).toContain('kill -s HUP -- "-$p"')
  })

  it('passes the shell its env and directory as arguments of the prefix', async () => {
    container().inspect.mockResolvedValue(info({ 'p9m.exec': 'p9m-vm-exec' }))
    await openShell(sandbox(), 80, 24)
    const spec = container().exec.mock.calls[0][0] as { Cmd: string[]; Env?: string[]; WorkingDir?: string }
    expect(spec.Cmd.slice(0, 9)).toEqual(['p9m-vm-exec', '-t', '-i', '-w', '/root', '-e', 'TERM=xterm-256color', '-e', 'HOME=/root'])
    expect(spec.Env).toBeUndefined()
    expect(spec.WorkingDir).toBeUndefined()
  })

  it('reads the label once for a container Id, and again for a new one', async () => {
    const name = sandbox()
    container().inspect.mockResolvedValueOnce(info({ 'p9m.exec': 'p9m-vm-exec' }, 'id-1'))
    expect(await execPrefixOf(name)).toBe('p9m-vm-exec')
    container().inspect.mockResolvedValueOnce(info({}, 'id-1'))
    expect(await execPrefixOf(name)).toBe('p9m-vm-exec')
    container().inspect.mockResolvedValueOnce(info({}, 'id-2'))
    expect(await execPrefixOf(name)).toBeNull()
  })

  it('does not cache a failed inspect', async () => {
    const name = sandbox()
    container().inspect.mockRejectedValueOnce(new Error('no such container'))
    await expect(execPrefixOf(name)).rejects.toThrow('no such container')
    container().inspect.mockResolvedValueOnce(info({ 'p9m.exec': 'p9m-vm-exec' }, 'id-3'))
    expect(await execPrefixOf(name)).toBe('p9m-vm-exec')
  })
})
