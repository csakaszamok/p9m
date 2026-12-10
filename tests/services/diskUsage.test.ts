import { describe, it, expect, vi, beforeEach } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-disk-'))
vi.stubEnv('DISK_USAGE_FILE', `${dir}/disk-usage.json`)

const { DU_COMMAND, diskDefault, diskLimitOf, withDiskLimit, measureOnce, measurementDone, diskOf, _resetDiskUsage } = await import('../../services/diskUsage')

const G = 1024 ** 3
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

describe('measureOnce', () => {
  beforeEach(() => _resetDiskUsage())
  const t0 = new Date('2026-10-05T10:00:00Z')
  const later = (min: number) => new Date(t0.getTime() + min * 60_000)

  it('measures running sandboxes again after the interval, asleep ones once after they stopped', async () => {
    const measure = vi.fn(async (n: string) => (n === 'p9m-a' ? 5 * G : 30 * G))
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
    const measure = vi.fn(async (_: string) => G)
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
    await measureOnce({ list: async () => [{ name: 'p9m-b', status: 'exited' }], measure: async () => 30 * G, now: () => t0, intervalMs: 1 })
    const composePath = tempCompose(compose())
    expect(diskOf('p9m-b', composePath)).toEqual({ limit: 20 * G, used: 30 * G, measured_at: t0.toISOString(), over: true })
    expect(diskOf('p9m-new', composePath)).toEqual({ limit: 20 * G, used: null, measured_at: null, over: false })
    _resetDiskUsage({ keepFile: true })
    expect(diskOf('p9m-b', composePath).used).toBe(30 * G)
  })

  it('a failed measurement leaves the last one and does not stop the round', async () => {
    const measure = vi.fn(async (n: string) => { if (n === 'p9m-a') throw new Error('no volume'); return G })
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'running' }], measure, now: () => t0, intervalMs: 1 })
    expect(diskOf('p9m-a', '/none').used).toBeNull()
    expect(diskOf('p9m-b', '/none').used).toBe(G)
  })

  it('forgets sandboxes that are gone (archived)', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => G, now: () => t0, intervalMs: 1 })
    await measureOnce({ list: async () => [], measure: async () => G, now: () => later(1), intervalMs: 1 })
    expect(diskOf('p9m-a', '/none').used).toBeNull()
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
