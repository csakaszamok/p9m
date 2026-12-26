import { describe, it, expect, vi, beforeEach } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-disk-'))
vi.stubEnv('DISK_USAGE_FILE', `${dir}/disk-usage.json`)

// The measuring container: a fake Docker that records what it was asked and answers with `du`'s output
const fake = vi.hoisted(() => ({ volumes: [] as Array<{ Name: string; Labels?: Record<string, string>; Options?: Record<string, string> }>, created: [] as unknown[], logs: '', status: 0, removed: 0, listed: [] as { Id: string; Created: number; Mounts: { Name: string }[] }[], gone: [] as string[] }))
vi.mock('dockerode', () => ({
  default: class {
    async listVolumes() { return { Volumes: fake.volumes } }
    async listContainers() { return fake.listed }
    getContainer(id: string) { return { inspect: async () => ({ Image: 'sha256:self' }), remove: async () => { fake.gone.push(id) } } }
    async createContainer(opts: unknown) {
      fake.created.push(opts)
      return { start: async () => {}, wait: async () => ({ StatusCode: fake.status }), logs: async () => frame(fake.logs), remove: async () => { fake.removed++ } }
    }
  },
}))
// Docker's log frames: [stream, 0, 0, 0, size (4 bytes)] then the bytes; 49 = '1', a digit
function frame(text: string): Buffer {
  const chunks = text.match(/[\s\S]{1,49}/g) ?? []
  return Buffer.concat(chunks.map(c => { const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(Buffer.byteLength(c), 4); return Buffer.concat([h, Buffer.from(c)]) }))
}
vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))

const { diskDefault, diskLimitOf, withDiskLimit, diskOf, _resetDiskUsage, layersByProject, diskPaths } = await import('../../services/diskUsage')
const { dropLeftMeasurements, DU_COMMAND, measureOnce, measurementDone, measureVolumes } = await import('../../services/diskSampler')

const G = 1024 ** 3
const M = 1024 ** 2
const compose = (labels: Record<string, string> = {}) => yaml.dump({ services: { sandbox: { image: 'dind', labels: { 'p9m.name': 'p9m-a', ...labels } } } })
const tempCompose = (text: string) => { const f = path.join(fs.mkdtempSync(path.join(dir, 'c-')), 'docker-compose.yml'); fs.writeFileSync(f, text); return f }

describe('disk limit', () => {
  it('SANDBOX_DISK, 20 GB by default; a bad value falls back with a warning', () => {
    expect(diskDefault({})).toEqual({ bytes: 20 * G, warnings: [] })
    expect(diskDefault({ SANDBOX_DISK: '50g' }).bytes).toBe(50 * G)
    const bad = diskDefault({ SANDBOX_DISK: 'lots' })
    expect(bad.bytes).toBe(20 * G)
    expect(bad.warnings[0]).toMatch(/SANDBOX_DISK/)
  })
  it("a sandbox's own limit is a label in its compose file, else the default", () => {
    expect(diskLimitOf('p9m-a', tempCompose(compose()))).toBe(20 * G)
    const out = withDiskLimit(compose(), 80 * G)
    expect(diskLimitOf('p9m-a', tempCompose(out))).toBe(80 * G)
    expect((yaml.load(out) as { services: { sandbox: { labels: Record<string, string> } } }).services.sandbox.labels['p9m.name']).toBe('p9m-a')
    expect(diskLimitOf('p9m-a', '/nonexistent/docker-compose.yml')).toBe(20 * G)
  })
})

describe('withDiskLimit: the inner Docker disk of a qemu sandbox', () => {
  type Sb = { labels: Record<string, string>; environment?: Record<string, string> }
  const sandbox = (text: string) => (yaml.load(text) as { services: { sandbox: Sb } }).services.sandbox
  const qemu = () => yaml.dump({ services: { sandbox: { image: 'qemu', labels: { 'p9m.name': 'p9m-a' }, environment: { FRP_TOKEN: 't', VM_DOCKER_DISK_MB: '20480' } } } })
  it('sets the label and VM_DOCKER_DISK_MB (MiB), keeping the rest of its environment', () => {
    const sb = sandbox(withDiskLimit(qemu(), 30 * G))
    expect(sb.labels['p9m.disk_limit']).toBe('30720m')
    expect(sb.environment).toEqual({ FRP_TOKEN: 't', VM_DOCKER_DISK_MB: '30720' })
  })
  it('a runtime without VM_DOCKER_DISK_MB gets no environment key', () => {
    const sb = sandbox(withDiskLimit(compose(), 30 * G))
    expect(sb.labels['p9m.disk_limit']).toBe('30720m')
    expect('environment' in sb).toBe(false)
  })
  it('an environment without the variable is left alone', () => {
    const text = yaml.dump({ services: { sandbox: { labels: {}, environment: { FRP_TOKEN: 't' } } } })
    expect(sandbox(withDiskLimit(text, 30 * G)).environment).toEqual({ FRP_TOKEN: 't' })
  })
})

describe('a measurement that Purgatorium was stopped in', () => {
  it('goes at the next start: only of its own sandboxes, and none made since', async () => {
    const c = (Id: string, Name: string, Created: number) => ({ Id, Created, Mounts: [{ Name }] })
    fake.listed = [c('left', 'p9m-a_docker_data', 100), c('now', 'p9m-a_docker_data', 300), c('other', 'other-a_docker_data', 100)]
    await dropLeftMeasurements(['p9m-a', 'p9m-b'], 200_000)
    expect(fake.gone).toEqual(['left'])
  })
})

describe('measureOnce', () => {
  beforeEach(() => _resetDiskUsage())
  const t0 = new Date('2026-10-05T10:00:00Z')
  const later = (min: number) => new Date(t0.getTime() + min * 60_000)

  it('measures running sandboxes again after the interval, asleep ones once after they stopped', async () => {
    const measure = vi.fn(async (n: string) => ({ docker_data: n === 'p9m-a' ? 5 * G : 30 * G }))
    let list = [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'exited' }]
    const deps = { list: async () => list, measure, intervalMs: 15 * 60_000 }
    await measureOnce({ ...deps, now: () => t0 })
    expect(measure.mock.calls.map(c => c[0])).toEqual(['p9m-a', 'p9m-b'])
    measure.mockClear()
    await measureOnce({ ...deps, now: () => later(5) })
    expect(measure).not.toHaveBeenCalled() // a: too soon; b: asleep, already measured
    await measureOnce({ ...deps, now: () => later(16) })
    expect(measure.mock.calls.map(c => c[0])).toEqual(['p9m-a'])
    measure.mockClear()
    list = [{ name: 'p9m-a', status: 'exited' }, { name: 'p9m-b', status: 'exited' }]
    await measureOnce({ ...deps, now: () => later(17) })
    expect(measure.mock.calls.map(c => c[0])).toEqual(['p9m-a']) // once more: it changed until it stopped
    measure.mockClear()
    await measureOnce({ ...deps, now: () => later(60) })
    expect(measure).not.toHaveBeenCalled()
  })

  // Its volumes are mounted by name, and Docker makes a missing one: a create taken back (compose down -v) while it
  // was measured left an empty volume behind
  it('leaves a sandbox alone while it is being created or woken', async () => {
    const measure = vi.fn(async (_: string) => ({ docker_data: G }))
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'running' }], measure, busy: n => n === 'p9m-a', now: () => t0 })
    expect(measure.mock.calls.map(c => c[0])).toEqual(['p9m-b'])
  })

  // A delete waits for it: the measuring container holds the volumes the delete is about to remove
  it('a measurement under way can be waited for, also one that fails', async () => {
    let fail!: (e: Error) => void
    const round = measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }], measure: () => new Promise((_, reject) => { fail = reject }), now: () => t0 })
    await vi.waitFor(() => expect(fail).toBeDefined())
    let done = false
    const waited = measurementDone('p9m-a').then(() => { done = true })
    await measurementDone('p9m-b') // not being measured: at once
    expect(done).toBe(false)
    fail(new Error('no volume'))
    await waited
    await round
  })

  it('reports use against the limit, over when above it, and keeps the results across a restart', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-b', status: 'exited' }], measure: async () => ({ docker_data: 30 * G }), now: () => t0, intervalMs: 1 })
    const composePath = tempCompose(compose())
    expect(diskOf('p9m-b', composePath)).toEqual({ limit: 20 * G, used: 30 * G, parts: { docker_data: 30 * G }, paths: {}, measured_at: t0.toISOString(), over: true })
    expect(diskOf('p9m-new', composePath)).toEqual({ limit: 20 * G, used: null, parts: null, paths: {}, measured_at: null, over: false })
    _resetDiskUsage({ keepFile: true })
    expect(diskOf('p9m-b', composePath).used).toBe(30 * G)
  })

  it('a failed measurement leaves the last one and does not stop the round', async () => {
    const measure = vi.fn(async (n: string) => { if (n === 'p9m-a') throw new Error('no volume'); return { docker_data: G } })
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'running' }], measure, now: () => t0, intervalMs: 1 })
    expect(diskOf('p9m-a', '/none').used).toBeNull()
    expect(diskOf('p9m-b', '/none').used).toBe(G)
  })

  it('forgets sandboxes that are gone (archived)', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), now: () => t0, intervalMs: 1 })
    await measureOnce({ list: async () => [], measure: async () => ({ docker_data: G }), now: () => later(1), intervalMs: 1 })
    expect(diskOf('p9m-a', '/none').used).toBeNull()
  })

  // Everything a sandbox keeps on the host: every volume of its compose project and its containers' writable layers
  it('the total is its volumes and its containers, each part kept', async () => {
    const layers = vi.fn(async () => new Map([['p9m-a', 10 * M], ['p9m-b', 3 * M]]))
    const measure = async (n: string): Promise<Record<string, number>> => (n === 'p9m-a' ? { docker_data: 143 * M, sandbox_root: 900 * M } : { docker_data: G })
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'exited' }], measure, layers, now: () => t0 })
    expect(diskOf('p9m-a', '/none')).toMatchObject({ used: 1053 * M, parts: { docker_data: 143 * M, sandbox_root: 900 * M, containers: 10 * M } })
    expect(diskOf('p9m-b', '/none')).toMatchObject({ used: G + 3 * M, parts: { docker_data: G, containers: 3 * M } })
    expect(layers).toHaveBeenCalledTimes(1) // size=1 is slow: once a round for all of them
  })

  it('asks for the writable layers only in a round that measures something', async () => {
    const layers = vi.fn(async () => new Map<string, number>())
    const deps = { list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers }
    await measureOnce({ ...deps, now: () => t0 })
    await measureOnce({ ...deps, now: () => later(1) })
    expect(layers).toHaveBeenCalledTimes(1)
  })

  it('a sandbox without containers has 0 for them; layers that cannot be read leave them out', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers: async () => new Map(), now: () => t0 })
    expect(diskOf('p9m-a', '/none').parts).toEqual({ docker_data: G, containers: 0 })
    _resetDiskUsage()
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers: async () => { throw new Error('socket') }, now: () => t0 })
    expect(diskOf('p9m-a', '/none')).toMatchObject({ used: G, parts: { docker_data: G } })
  })

  it('the limit applies to the total', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: 15 * G, sandbox_root: 6 * G }), now: () => t0 })
    expect(diskOf('p9m-a', tempCompose(compose())).over).toBe(true)
  })

  // Before 0.23.3 only a total was kept: shown until the next measurement, which comes at once, also for an asleep one
  it('an entry of the old shape (no parts) is shown and measured again', async () => {
    fs.writeFileSync(`${dir}/disk-usage.json`, JSON.stringify({ 'p9m-a': { used: 5 * G, at: t0.toISOString(), running: false } }))
    _resetDiskUsage({ keepFile: true })
    expect(diskOf('p9m-a', '/none')).toMatchObject({ used: 5 * G, parts: null })
    const measure = vi.fn(async () => ({ docker_data: 6 * G }))
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure, now: () => later(1) })
    expect(measure).toHaveBeenCalledTimes(1)
    expect(diskOf('p9m-a', '/none')).toMatchObject({ used: 6 * G, parts: { docker_data: 6 * G } })
  })
})

describe('layersByProject', () => {
  it("sums the containers' writable layers (SizeRw) per compose project", () => {
    const p = (project?: string): Record<string, string> => (project ? { 'com.docker.compose.project': project } : {})
    const sizes = layersByProject([
      { Labels: p('p9m-a'), SizeRw: 10 },
      { Labels: p('p9m-a'), SizeRw: 5 },
      { Labels: p('p9m-b') }, // no size: 0
      { Labels: p(), SizeRw: 99 }, // no project: not a sandbox's
      { Labels: p('p9m-c'), SizeRw: 7 },
    ])
    expect(Object.fromEntries(sizes)).toEqual({ 'p9m-a': 15, 'p9m-b': 0, 'p9m-c': 7 })
  })
})

describe('measureVolumes', () => {
  beforeEach(() => { fake.created = []; fake.removed = 0; fake.status = 0 })
  const vol = (project: string, v: string) => ({ Name: `${project}_${v}`, Labels: { 'com.docker.compose.project': project, 'com.docker.compose.volume': v } })

  it("every volume of the project in one container, one du per mount, named as in the compose file", async () => {
    fake.volumes = [vol('p9m-a', 'docker_data'), vol('p9m-a', 'sandbox_root'), { Name: 'p9m-a_odd' }]
    fake.logs = '140000\t/d/p9m-a_docker_data\n900\t/d/p9m-a_sandbox_root\n4\t/d/p9m-a_odd\n'
    expect(await measureVolumes('p9m-a')).toEqual({ docker_data: 140000 * 1024, sandbox_root: 900 * 1024, odd: 4 * 1024 })
    expect(fake.created).toHaveLength(1)
    const opts = fake.created[0] as { Image: string; User: string; NetworkDisabled: boolean; HostConfig: { Binds: string[] } }
    // The volumes are root's inside
    expect(opts.User).toBe('0:0')
    expect(opts.Image).toBe('sha256:self')
    expect(opts.NetworkDisabled).toBe(true)
    expect(opts.HostConfig.Binds).toEqual(['p9m-a_docker_data:/d/p9m-a_docker_data:ro', 'p9m-a_sandbox_root:/d/p9m-a_sandbox_root:ro', 'p9m-a_odd:/d/p9m-a_odd:ro'])
    expect(fake.removed).toBe(1)
  })

  it("a VM's system folders: each its upper folder in the sandbox's own volume, read-only; neither their overlays, nor that volume whole", async () => {
    const overlay = (d: string) => ({ ...vol('p9m-a', `system_${d}`), Options: { type: 'overlay' } })
    fake.volumes = [vol('p9m-a', 'sandbox_root'), overlay('etc'), overlay('usr'), { ...vol('p9m-a', 'system'), Labels: { ...vol('p9m-a', 'system').Labels, 'p9m.system': 'p9m' } }]
    fake.logs = '9\t/d/p9m-a_sandbox_root\n4\t/d/p9m-a_system_etc\n5\t/d/p9m-a_system_usr\n'
    expect(await measureVolumes('p9m-a')).toEqual({ sandbox_root: 9 * 1024, system_etc: 4 * 1024, system_usr: 5 * 1024 })
    const { HostConfig } = fake.created[0] as { HostConfig: { Binds: string[]; Mounts: unknown[] } }
    expect(HostConfig.Binds).toEqual(['p9m-a_sandbox_root:/d/p9m-a_sandbox_root:ro'])
    expect(HostConfig.Mounts).toEqual(['etc', 'usr'].map(d => ({ Type: 'volume', Source: 'p9m-a_system', Target: `/d/p9m-a_system_${d}`, ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: `${d}/upper` } })))
  })

  it('of one made before 0.26 and not moved yet the overlays are left out: they would count the shared base', async () => {
    fake.volumes = [vol('p9m-a', 'sandbox_root'), { ...vol('p9m-a', 'system_etc'), Options: { type: 'overlay', o: 'lowerdir=/x/opt/sandboxes/.Bases/k/etc,upperdir=/x' } }]
    fake.logs = '9\t/d/p9m-a_sandbox_root\n'
    expect(await measureVolumes('p9m-a')).toEqual({ sandbox_root: 9 * 1024 })
    expect((fake.created[0] as { HostConfig: { Binds: string[] } }).HostConfig.Binds).toEqual(['p9m-a_sandbox_root:/d/p9m-a_sandbox_root:ro'])
  })

  it('du failing on a file still gives the sizes; no size at all is an error; no volume is not measured', async () => {
    fake.volumes = [vol('p9m-a', 'docker_data')]
    fake.status = 1
    fake.logs = '12\t/d/p9m-a_docker_data\n'
    expect(await measureVolumes('p9m-a')).toEqual({ docker_data: 12 * 1024 })
    fake.logs = ''
    await expect(measureVolumes('p9m-a')).rejects.toThrow(/du/)
    expect(fake.removed).toBe(2)
    fake.volumes = []
    await expect(measureVolumes('p9m-a')).rejects.toThrow(/no volume/)
    expect(fake.created).toHaveLength(2)
  })
})

describe('diskPaths: where each volume is in the sandbox', () => {
  it('from its compose file, the qemu VM root left off, binds of files ignored', () => {
    const text = (prefix: string) => yaml.dump({ services: { sandbox: { volumes: ['${sandbox_dir}/certs:/certs:ro', '/etc/x:/x', `docker_data:${prefix}/var/lib/docker`, `sandbox_root:${prefix}/root`, { type: 'volume', source: 'sandbox_home', target: `${prefix}/home` }] } } })
    const want = { docker_data: '/var/lib/docker', sandbox_root: '/root', sandbox_home: '/home' }
    expect(diskPaths(text(''))).toEqual(want)
    expect(diskPaths(text('/vm/rootfs'))).toEqual(want)
    expect(diskPaths('services: {}')).toEqual({})
  })
})

// du counts allocated blocks: the qemu runtime's inner Docker disk is one sparse file, as large as the limit but mostly holes
describe.skipIf(process.platform === 'win32')('what the measurement counts', () => {
  it('a sparse 1 GB file with 10 MB written is about 10 MB', () => {
    const d = fs.mkdtempSync(path.join(dir, 'sparse-'))
    const f = path.join(d, 'p9m-docker.img')
    fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, 1024 ** 3)
    const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.alloc(10 * 1024 ** 2, 1), 0, 10 * 1024 ** 2, 0); fs.closeSync(fd)
    expect(DU_COMMAND).not.toContain('apparent-size')
    const kb = Number(execFileSync('sh', ['-c', DU_COMMAND.replace('/d/*', `${d}/*`)], { encoding: 'utf8' }).trim().split(/\s+/)[0])
    expect(kb * 1024).toBeGreaterThanOrEqual(10 * 1024 ** 2)
    expect(kb * 1024).toBeLessThan(20 * 1024 ** 2)
  })
})
