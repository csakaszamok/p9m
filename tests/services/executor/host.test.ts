import { describe, it, expect, vi, beforeEach } from 'vitest'

const docker = { hostResources: vi.fn(async () => ({ cpus: 8, memory: 16e9 })), dockerRuntimes: vi.fn(async () => ['runc', 'sysbox-runc']), dockerHostInfo: vi.fn(async () => ({ OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0', Architecture: 'x86_64', NCPU: 8 })), engineApiVersion: vi.fn(async () => '1.48') }
vi.mock('../../../services/docker', () => docker)
const defaults = { defaultRuntime: vi.fn(async () => 'sysbox'), runtimeMissing: vi.fn(async (name: string) => (name === 'kata' ? 'no kata' : null)) }
vi.mock('../../../services/defaultRuntime', () => defaults)
const dockerDiskFree = vi.fn(async () => 5e9)
vi.mock('../../../services/diskFree', () => ({ dockerDiskFree }))
const qemu = { onDockerDesktopWindows: vi.fn(async () => false), kvmProblem: vi.fn(async () => 'no /dev/kvm') }
vi.mock('../../../services/qemuHost', () => qemu)
vi.mock('../../../services/hardDisk', () => ({ hardDisks: async () => ({ hard: false, why: 'no quotas', sandboxes: { 'p9m-a': {} }, at: '' }) }))
vi.mock('../../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))

type Fake = { Config?: { Labels?: Record<string, string> }; NetworkSettings?: { Networks: Record<string, { IPAddress: string }> } }
let containers: Record<string, Fake> = {}
let listed: Array<{ Id: string }> = []
const listContainers = vi.fn(async (_o: unknown) => listed)
const refusal = { err: Object.assign(new Error('no such container'), { statusCode: 404 }) as Error }
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({
  getContainer: (id: string) => ({ inspect: async () => { if (!containers[id]) throw refusal.err; return containers[id] } }),
  listContainers,
}) }))

const { executor } = await import('../../../services/executor')
const { hostInfo, inspectWeb } = await import('../../../services/hostInfo')
const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const on = (service: string, Networks: Record<string, { IPAddress: string }>): Fake =>
  ({ Config: { Labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': service } }, NetworkSettings: { Networks } })
const NETWORKS = { 'sablier-net': { IPAddress: '172.20.0.5' }, 'egress-net': { IPAddress: '10.214.0.2' }, 'traefik-net': { IPAddress: '' } }
const ANSWER = { networks: { 'sablier-net': '172.20.0.5', 'egress-net': '10.214.0.2' } }

beforeEach(() => { vi.clearAllMocks(); containers = {}; listed = []; refusal.err = Object.assign(new Error('no such container'), { statusCode: 404 }) })

describe('host.info', () => {
  it('everything, when nothing is named', async () => {
    containers = { self: on('p9m-executor', {}) }
    expect(await executor().call(admin, 'host.info', {})).toEqual({
      resources: { cpus: 8, memory: 16e9 }, runtimes: ['runc', 'sysbox-runc'], defaultRuntime: 'sysbox', runtimeMissing: null,
      os: { OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0', Architecture: 'x86_64' }, apiVersion: '1.48', diskFree: 5e9, desktopWindows: false, kvm: 'no /dev/kvm', load: null, instant: false, openPorts: [], hardDisk: { hard: false, why: 'no quotas' }, pool: { wanted: 0, ready: 0, filling: false, memory: null, stuck: [] },
    })
  })
  it("everything, for anyone but the admin: without the whole server's use", async () => {
    for (const c of [{ sub: 'ann@x.test', role: 'user', via: 'session' }, { sub: 'boss@x.test', role: 'admin', via: 'token', tokenId: 't9', sandbox: 'p9m-a' }, { sub: 'system', role: 'system', via: 'system', task: 'web-start' }] as const) {
      const all = await executor().call(c, 'host.info', {})
      expect(all).toHaveProperty('kvm')
      expect(all).toMatchObject({ instant: false })
      for (const k of ['load', 'pool', 'openPorts', 'hardDisk']) expect(all).not.toHaveProperty(k)
    }
  })
  it('only what is asked for: no probe container for the size of the host', async () => {
    expect(await hostInfo(admin, ['resources'])).toEqual({ resources: { cpus: 8, memory: 16e9 } })
    for (const f of [dockerDiskFree, qemu.kvmProblem, qemu.onDockerDesktopWindows, defaults.runtimeMissing, docker.dockerRuntimes]) expect(f).not.toHaveBeenCalled()
  })
  it('runtimeMissing is about the runtime named', async () => {
    expect(await hostInfo(admin, ['runtimeMissing'], 'kata')).toEqual({ runtimeMissing: 'no kata' })
    expect(defaults.defaultRuntime).not.toHaveBeenCalled()
  })
  it("openPorts: Purgatorium's own that others reach past Traefik's two entrances for them", async () => {
    const at = (service: string, ...Ports: Array<{ IP?: string; PrivatePort: number; PublicPort?: number }>) => ({ Id: service, Labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': service }, Ports })
    containers = { self: on('p9m-executor', {}) }
    const ask = async (...l: Array<{ Id: string }>) => { listed = l; return (await hostInfo(admin, ['openPorts'])).openPorts }
    const everywhere = (PrivatePort: number, PublicPort: number) => [{ IP: '0.0.0.0', PrivatePort, PublicPort }, { IP: '::', PrivatePort, PublicPort }]
    const traefik = at('traefik', ...everywhere(8080, 80), ...everywhere(8443, 443), { PrivatePort: 80 })
    expect(await ask(traefik, at('p9m', { IP: '127.0.0.1', PrivatePort: 3000, PublicPort: 8081 }, { IP: '::1', PrivatePort: 3000, PublicPort: 8081 }), at('registry', { PrivatePort: 5000 }), at('grafana', ...everywhere(3000, 3000)))).toEqual([])
    expect(listContainers).toHaveBeenLastCalledWith({ filters: JSON.stringify({ label: ['com.docker.compose.project=p9m'] }) })
    expect(await ask(at('p9m', ...everywhere(3000, 8081)))).toEqual(['0.0.0.0:8081 (p9m)', '[::]:8081 (p9m)'])
    expect(await ask(at('p9m', { IP: '100.64.0.7', PrivatePort: 3000, PublicPort: 8081 }), at('registry', { PrivatePort: 5000, PublicPort: 5000 }), at('registry-cache', ...everywhere(5000, 5001).slice(1)))).toEqual(['100.64.0.7:8081 (p9m)', '0.0.0.0:5000 (registry)', '[::]:5001 (registry-cache)'])
    // Its entrances for the sandboxes, as an override file from before 0.30 may publish them
    expect(await ask(at('traefik', { IP: '0.0.0.0', PrivatePort: 443, PublicPort: 443 }, { IP: '127.0.0.1', PrivatePort: 80, PublicPort: 80 }))).toEqual(['0.0.0.0:443 (traefik)'])
    // Not known is not none
    containers = { self: { Config: { Labels: {} } } }
    await expect(ask()).rejects.toThrow("not one of docker compose's")
  })
  it("Docker's error comes through", async () => {
    docker.hostResources.mockRejectedValueOnce(new Error('no Docker'))
    await expect(hostInfo(admin, ['resources'])).rejects.toThrow('no Docker')
  })
})

describe('host.webNetworks', () => {
  const ask = () => executor().call(admin, 'host.webNetworks', {})
  it("the web itself: its own addresses, nothing listed", async () => {
    containers = { self: on('p9m', NETWORKS) }
    expect(await ask()).toEqual(ANSWER)
    expect(listContainers).not.toHaveBeenCalled()
  })
  it("another service of the project: the web's container's", async () => {
    containers = { self: on('executor', { 'sablier-net': { IPAddress: '172.20.0.9' } }), web: on('p9m', NETWORKS) }
    listed = [{ Id: 'web' }]
    expect(await ask()).toEqual(ANSWER)
    expect(JSON.parse((listContainers.mock.calls[0][0] as { filters: string }).filters)).toEqual({ label: ['com.docker.compose.project=p9m', 'com.docker.compose.service=p9m'] })
  })
  it('not made by compose, or its service has another name: its own', async () => {
    containers = { self: { NetworkSettings: { Networks: NETWORKS } } }
    expect(await ask()).toEqual(ANSWER)
    containers = { self: on('purgatorium', NETWORKS) }
    expect(await ask()).toEqual(ANSWER)
  })
  it('no such container: noContainer, which inspectWeb gives as a 404; any other failure is an error', async () => {
    expect(await ask()).toEqual({ noContainer: true })
    await expect(inspectWeb()).rejects.toMatchObject({ statusCode: 404 })
    refusal.err = new Error('socket hang up')
    await expect(ask()).rejects.toThrow('socket hang up')
  })
})
