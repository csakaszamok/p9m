import { describe, it, expect, vi, beforeEach } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-disk-'))
vi.stubEnv('DISK_USAGE_FILE', `${dir}/disk-usage.json`)

// The measuring container: a fake Docker that records what it was asked and answers with `du`'s output
// on: what a step of the container does instead
type Step = 'create' | 'start' | 'wait' | 'remove'
const fake = vi.hoisted(() => ({ on: {} as Partial<Record<Step, () => Promise<unknown>>>, asked: [] as unknown[], steps: [] as string[], volumes: [] as Array<{ Name: string; Labels?: Record<string, string>; Options?: Record<string, string> }>, created: [] as unknown[], logs: '', status: 0, removed: 0, listed: [] as { Id: string; Created: number; Mounts: { Name: string }[] }[], gone: [] as string[] }))
vi.mock('dockerode', () => ({
  default: class {
    async listVolumes() { fake.asked.push('volumes'); return { Volumes: fake.volumes } }
    async listContainers(opts: unknown) { fake.asked.push(opts); return fake.listed }
    getContainer(id: string) { return { inspect: async () => ({ Image: 'sha256:self' }), remove: async () => { fake.gone.push(id) } } }
    async createContainer(opts: unknown) {
      fake.created.push(opts)
      const step = async (s: Step, usual?: unknown) => { fake.steps.push(s); return fake.on[s] ? await fake.on[s]!() : usual }
      await step('create')
      return { start: () => step('start'), wait: () => step('wait', { StatusCode: fake.status }), logs: async () => frame(fake.logs), remove: async () => { await step('remove'); fake.removed++ } }
    }
  },
}))
// Docker's log frames: [stream, 0, 0, 0, size (4 bytes)] then the bytes; 49 = '1', a digit
function frame(text: string): Buffer {
  const chunks = text.match(/[\s\S]{1,49}/g) ?? []
  return Buffer.concat(chunks.map(c => { const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(Buffer.byteLength(c), 4); return Buffer.concat([h, Buffer.from(c)]) }))
}
vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))

const { diskDefault, diskLimitOf, withDiskLimit, diskOf, _resetDiskUsage, diskPaths } = await import('../../services/diskUsage')
const { containerLayers, dropLeftMeasurements, DU_COMMAND, measureOnce, measurementDone, measureVolumes } = await import('../../services/diskSampler')

const G = 1024 ** 3
const M = 1024 ** 2
const MIN = 60_000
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

  // Its volumes are needed (a delete, a restore), and the measuring container holds them
  describe('a measurement under way that is ended', () => {
    /** One that goes on until it is ended, and is gone only after `gone()` */
    const slow = () => {
      let gone!: () => void
      const signals: AbortSignal[] = []
      const measure = vi.fn((_: string, signal: AbortSignal) => { signals.push(signal); return new Promise<Record<string, number>>((_ok, reject) => { gone = () => reject(signal.reason) }) })
      return { measure, signals, gone: () => gone() }
    }

    it('is told so, and is over once its container is gone, for two callers at once', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const m = slow()
      const round = measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }], measure: m.measure, now: () => t0 })
      await vi.waitFor(() => expect(m.signals).toHaveLength(1))
      await measurementDone('p9m-b') // not being measured: at once, and nothing of the other's
      expect(m.signals[0].aborted).toBe(false)
      let done = 0
      const callers = [1, 2].map(() => measurementDone('p9m-a').then(() => { done++ }))
      expect(m.signals[0].aborted).toBe(true)
      await new Promise(r => setTimeout(r, 5))
      expect(done).toBe(0)
      m.gone()
      await Promise.all([...callers, round])
      expect(errors).not.toHaveBeenCalled() // not a failure
      errors.mockRestore()
    })

    it('leaves the last numbers, and is due again by what it took, also one that sleeps', async () => {
      let t = t0
      const measure = vi.fn(async (_: string): Promise<Record<string, number>> => ({ docker_data: G }))
      const deps = { now: () => t, measure }
      await measureOnce({ ...deps, list: async () => [{ name: 'p9m-a', status: 'running' }] })
      const asleep = { ...deps, list: async () => [{ name: 'p9m-a', status: 'exited' }] }
      const m = slow()
      t = later(20)
      const round = measureOnce({ ...asleep, measure: m.measure })
      await vi.waitFor(() => expect(m.signals).toHaveLength(1))
      t = later(22)
      const ended = measurementDone('p9m-a')
      m.gone()
      await Promise.all([ended, round])
      expect(diskOf('p9m-a', '/none')).toMatchObject({ used: G, measured_at: t0.toISOString() })
      measure.mockClear()
      t = later(61)
      await measureOnce(asleep)
      expect(measure).not.toHaveBeenCalled()
      t = later(62)
      await measureOnce(asleep)
      await measureOnce(asleep)
      expect(measure).toHaveBeenCalledTimes(1)
    })

    it('nobody waits for the containers\' sizes either; the volumes measured before are not taken for those after', async () => {
      let answer!: (bytes: number) => void
      const round = measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers: () => new Promise(r => { answer = r }), now: () => t0 })
      await vi.waitFor(() => expect(answer).toBeDefined())
      await measurementDone('p9m-a')
      answer(1)
      await round
      expect(diskOf('p9m-a', '/none').used).toBeNull()
    })
  })

  describe('how often: the longer of 15 minutes and 20 times what it took', () => {
    let t = t0
    /** Measures p9m-a, which takes so many minutes */
    const taking = (min: number, fail = false) => vi.fn(async (_: string) => { t = new Date(t.getTime() + min * MIN); if (fail) throw new Error('no size'); return { docker_data: G } })
    const deps = (measure: (n: string) => Promise<Record<string, number>>, status = 'running') => ({ list: async () => [{ name: 'p9m-a', status }], measure, now: () => t })
    /** Whether it is measured at that minute */
    const at = async (min: number, status = 'running') => { t = later(min); const measure = taking(0); await measureOnce(deps(measure, status)); return measure.mock.calls.length > 0 }
    beforeEach(() => { t = t0; vi.spyOn(console, 'error').mockImplementation(() => {}); return () => { vi.mocked(console.error).mockRestore() } })

    it('a quick one after 15 minutes, a slow one after 20 times its own, counted from its end', async () => {
      await measureOnce(deps(taking(0.5)))
      expect(await at(15)).toBe(false)
      expect(await at(15.5)).toBe(true)
      _resetDiskUsage(); t = t0
      await measureOnce(deps(taking(2)))
      expect(await at(41)).toBe(false)
      expect(await at(42)).toBe(true)
    })
    it('at least every 6 hours', async () => {
      await measureOnce(deps(taking(29)))
      expect(await at(29 + 359)).toBe(false)
      expect(await at(29 + 360)).toBe(true)
    })
    it('a restart does not forget what it took; an entry from before it was kept is due after 15 minutes', async () => {
      await measureOnce(deps(taking(2)))
      _resetDiskUsage({ keepFile: true })
      expect(await at(41)).toBe(false)
      fs.writeFileSync(`${dir}/disk-usage.json`, JSON.stringify({ 'p9m-a': { used: G, parts: { docker_data: G }, at: t0.toISOString(), running: true } }))
      _resetDiskUsage({ keepFile: true })
      expect(await at(14)).toBe(false)
      expect(await at(15)).toBe(true)
    })
    it('one that failed waits by what it took, a restart or not, and its last numbers stay', async () => {
      await measureOnce(deps(taking(0)))
      t = later(15)
      await measureOnce(deps(taking(3, true)))
      expect(diskOf('p9m-a', '/none')).toMatchObject({ used: G, measured_at: t0.toISOString(), over: false })
      expect(await at(19)).toBe(false)
      _resetDiskUsage({ keepFile: true })
      expect(await at(18 + 59)).toBe(false)
      expect(await at(18 + 60)).toBe(true)
      expect(await at(18 + 60 + 15)).toBe(true) // the failure is over
    })
    it('also one never measured, and one that sleeps', async () => {
      await measureOnce(deps(taking(1, true), 'exited'))
      expect(diskOf('p9m-a', '/none')).toMatchObject({ used: null, parts: null, measured_at: null, over: false })
      expect(await at(20, 'exited')).toBe(false)
      expect(await at(21, 'exited')).toBe(true)
      expect(await at(600, 'exited')).toBe(false)
    })
    it('one that stopped is measured at once, however long the last one took', async () => {
      await measureOnce(deps(taking(10)))
      expect(await at(11, 'exited')).toBe(true)
    })
    it.each([['', false], [', over a restart', true]])('one measured asleep that woke and stopped again before it was due is measured once more%s', async (_, restart) => {
      await measureOnce(deps(taking(10), 'exited'))
      expect(await at(60)).toBe(false) // it runs, not due before minute 210
      if (restart) _resetDiskUsage({ keepFile: true })
      expect(await at(180, 'exited')).toBe(true)
      expect(await at(600, 'exited')).toBe(false)
    })
    it.each([['', false], [', over a restart', true]])('also when its measurement failed while it ran%s', async (_, restart) => {
      await measureOnce(deps(taking(0), 'exited'))
      t = later(60)
      await measureOnce(deps(taking(1, true)))
      if (restart) _resetDiskUsage({ keepFile: true })
      expect(await at(80, 'exited')).toBe(false)
      expect(await at(81, 'exited')).toBe(true)
      expect(await at(600, 'exited')).toBe(false)
    })
    it('also when a restore ended it while it ran', async () => {
      await measureOnce(deps(taking(0), 'exited'))
      t = later(60)
      let begun = false
      const round = measureOnce(deps((_n: string, signal?: AbortSignal) => { begun = true; return new Promise((_ok, reject) => { signal!.addEventListener('abort', () => reject(signal!.reason)) }) }))
      await vi.waitFor(() => expect(begun).toBe(true))
      await measurementDone('p9m-a')
      await round
      expect(await at(75, 'exited')).toBe(true)
    })
    // A round, with a slow measurement in it, looks at who runs only at its start
    it.each<[string, number, string, number]>([
      ['since it was measured', 20, 'p9m-a', 0],
      ['while it was measured', 5, 'p9m-a', 10],
      ['after the round began, before its turn', 2, 'p9m-first', 4],
    ])('one that woke and stopped again unseen, %s, is measured once more', async (_, woke, slow, min) => {
      let wokenAt: number | undefined
      const measured: string[] = []
      const list = async () => [...(slow === 'p9m-first' ? [{ name: 'p9m-first', status: 'running' }] : []), { name: 'p9m-a', status: 'exited' }]
      const round = (took: number) => measureOnce({ list, now: () => t, wokenAt: n => n === 'p9m-a' ? wokenAt : undefined, measure: async n => {
        measured.push(n)
        if (n === slow) t = new Date(t.getTime() + took * MIN)
        if (woke < 20) wokenAt = later(woke).getTime()
        return { docker_data: G }
      } })
      await round(min)
      wokenAt = later(woke).getTime()
      const times = () => measured.filter(n => n === 'p9m-a').length
      expect(times()).toBe(1)
      for (const at of [30, 31, 60, 600]) { t = later(at); await round(0) }
      expect(times()).toBe(2)
    })
    it('one whose start ended while the list was read counts as having run', async () => {
      let wokenAt: number | undefined
      const measure = vi.fn(async (_: string) => ({ docker_data: G }))
      const round = (list: () => void = () => {}) => measureOnce({ list: async () => { list(); return [{ name: 'p9m-a', status: 'exited' }] }, measure, now: () => t, wokenAt: () => wokenAt })
      await round(() => { wokenAt = later(1).getTime(); t = later(2) })
      for (const at of [30, 60, 90]) { t = later(at); await round() }
      expect(measure).toHaveBeenCalledTimes(2)
    })
    it('a wake from the future (the clock was set back) is not taken for one again and again', async () => {
      const measure = vi.fn(async (_: string) => ({ docker_data: G }))
      const round = (min: number) => measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure, now: () => later(min), wokenAt: () => later(100).getTime() })
      for (const min of [0, 1, 2, 3]) await round(min)
      expect(measure).toHaveBeenCalledTimes(1)
      for (const min of [101, 102, 103]) await round(min)
      expect(measure).toHaveBeenCalledTimes(2)
    })
    it('an entry from the future (the clock was set back) is due, a failure too', async () => {
      const at0 = later(5000).toISOString()
      for (const entry of [{ at: at0 }, { at: t0.toISOString(), failed: { at: at0, took: 0 } }]) {
        fs.writeFileSync(`${dir}/disk-usage.json`, JSON.stringify({ 'p9m-a': { used: G, parts: { docker_data: G }, took: 0, running: true, ...entry } }))
        _resetDiskUsage({ keepFile: true })
        expect(await at(1)).toBe(true)
        expect(await at(2)).toBe(false)
      }
    })
    it('each one is kept as soon as it is there, a failure too', async () => {
      const kept = () => JSON.parse(fs.readFileSync(`${dir}/disk-usage.json`, 'utf8')) as Record<string, unknown>
      const seen: string[][] = []
      const measure = async (n: string) => { if (n !== 'p9m-a') seen.push(Object.keys(kept())); if (n === 'p9m-b') throw new Error('no size'); return { docker_data: G } }
      await measureOnce({ list: async () => ['p9m-a', 'p9m-b', 'p9m-c'].map(name => ({ name, status: 'running' })), measure, now: () => t })
      expect(seen).toEqual([['p9m-a'], ['p9m-a', 'p9m-b']])
    })
  })

  it("asking for its containers' sizes counts into what it took", async () => {
    let t = t0
    const measure = vi.fn(async (_: string) => ({ docker_data: G }))
    const deps = { list: async () => [{ name: 'p9m-a', status: 'running' }], measure, layers: async () => { t = new Date(t.getTime() + 2 * MIN); return 1 }, now: () => t }
    await measureOnce(deps)
    t = later(41)
    await measureOnce(deps)
    expect(measure).toHaveBeenCalledTimes(1)
    t = later(42)
    await measureOnce(deps)
    expect(measure).toHaveBeenCalledTimes(2)
  })

  // Walking a container's writable layer costs Docker as much as du: never those of the sleeping ones too
  it("Docker is asked for the sizes of one sandbox's containers only", async () => {
    fake.asked = []
    fake.listed = [{ SizeRw: 9 }, { SizeRw: 5 }, {}] as never // no size: Docker leaves a 0 out
    expect(await containerLayers('p9m-a')).toBe(14)
    expect(fake.asked).toEqual([{ all: true, size: true, filters: { label: ['com.docker.compose.project=p9m-a'] } }])
    fake.listed = []
    expect(await containerLayers('p9m-a')).toBe(0) // deep sleep: it has none
  })

  describe('thousands of sleeping sandboxes', () => {
    const many = Array.from({ length: 3000 }, (_, i) => ({ name: `p9m-s${i}`, status: 'exited' }))

    it('once measured, a round asks Docker nothing about them', async () => {
      fs.writeFileSync(`${dir}/disk-usage.json`, JSON.stringify(Object.fromEntries(many.map(s => [s.name, { used: G, parts: { docker_data: G }, at: t0.toISOString(), running: false }]))))
      _resetDiskUsage({ keepFile: true })
      fake.asked = []
      fake.created = []
      await measureOnce({ list: async () => many, measure: measureVolumes, layers: containerLayers, now: () => later(24 * 60) })
      expect([fake.asked, fake.created]).toEqual([[], []])
    })

    it('all due at once: a round ends after 5 minutes, and in the next one those just made and just stopped come first', async () => {
      let t = t0
      const measured: string[] = []
      const measure = async (n: string) => { measured.push(n); t = new Date(t.getTime() + 2 * MIN); return { docker_data: G } }
      let list = [...many, { name: 'p9m-a', status: 'running' }]
      const deps = { list: async () => list, measure, now: () => t }
      await measureOnce(deps)
      expect(measured).toEqual(['p9m-a', 'p9m-s0', 'p9m-s1'])
      measured.length = 0
      list = [...many, { name: 'p9m-a', status: 'exited' }, { name: 'p9m-new', status: 'running' }]
      await measureOnce(deps)
      expect(measured).toEqual(['p9m-new', 'p9m-a', 'p9m-s2'])
    })

    it('when the others fill the 5 minutes, one of them is still measured at the end, and only one; one that cannot be now is passed over', async () => {
      let t = t0
      const measured: string[] = []
      const running = Array.from({ length: 9 }, (_, i) => ({ name: `p9m-r${i}`, status: 'running' }))
      await measureOnce({
        list: async () => [...running, ...many], busy: n => n === 'p9m-s0', now: () => t,
        measure: async n => { measured.push(n); t = new Date(t.getTime() + 2 * MIN); return { docker_data: G } },
      })
      expect(measured).toEqual(['p9m-r0', 'p9m-r1', 'p9m-r2', 'p9m-s1'])
    })

    it('then the ones that run, the oldest first; those that sleep since long last, never measured before the oldest', async () => {
      const entry = (min: number, more = {}) => ({ used: G, parts: { docker_data: G }, at: later(min).toISOString(), running: true, ...more })
      fs.writeFileSync(`${dir}/disk-usage.json`, JSON.stringify({
        'old-shape': { used: G, at: later(-900).toISOString(), running: false },
        'runs-2': entry(-100), 'runs-1': entry(-300), 'runs-failed': entry(-900, { failed: { at: later(-200).toISOString(), took: 0 } }), stopped: entry(-1),
      }))
      _resetDiskUsage({ keepFile: true })
      const measured: string[] = []
      await measureOnce({
        list: async () => [['old-shape', 'exited'], ['never', 'exited'], ['runs-2', 'running'], ['runs-1', 'running'], ['runs-failed', 'running'], ['stopped', 'exited'], ['new', 'running']].map(([name, status]) => ({ name, status })),
        measure: async n => { measured.push(n); return { docker_data: G } }, now: () => t0,
      })
      expect(measured).toEqual(['new', 'stopped', 'runs-1', 'runs-failed', 'runs-2', 'never', 'old-shape'])
    })
  })

  it('reports use against the limit, over when above it, and keeps the results across a restart', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-b', status: 'exited' }], measure: async () => ({ docker_data: 30 * G }), now: () => t0, intervalMs: 1 })
    const composePath = tempCompose(compose())
    expect(diskOf('p9m-b', composePath)).toEqual({ limit: 20 * G, used: 30 * G, parts: { docker_data: 30 * G }, paths: {}, measured_at: t0.toISOString(), over: true })
    expect(diskOf('p9m-new', composePath)).toEqual({ limit: 20 * G, used: null, parts: null, paths: {}, measured_at: null, over: false })
    _resetDiskUsage({ keepFile: true })
    expect(diskOf('p9m-b', composePath).used).toBe(30 * G)
  })

  describe('where the kernel counts', () => {
    const at = '2026-01-02T00:00:00.000Z', held = { bytes: 21 * G, files: 9 }
    const disks = (more: object = {}, hard = true) => ({ hard, why: null, at, sandboxes: { 'p9m-a': { used: { bytes: 20.5 * G, files: 7 }, limit: null, held, ...more } } })
    it('its number is the use, with what holds the sandbox', () => {
      const composePath = tempCompose(compose()), info = { limit: 20 * G, used: 20.5 * G, parts: null, paths: {}, measured_at: at, over: true, hard: { held: 21 * G, files: 7, files_held: 9 } }
      expect(diskOf('p9m-a', composePath, disks())).toEqual(info)
      expect(diskOf('p9m-a', composePath, disks({ unfinished: true }))).toEqual({ ...info, waits: true })
    })
    it('one that has no limit yet says so, with its last measurement; elsewhere nothing changes', async () => {
      await measureOnce({ list: async () => [{ name: 'p9m-old', status: 'exited' }, { name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), now: () => t0, intervalMs: 1 })
      expect(diskOf('p9m-old', '/none', disks())).toMatchObject({ used: G, measured_at: t0.toISOString(), waits: true })
      expect(diskOf('p9m-a', '/none', disks({ held: null, unfinished: true }))).toMatchObject({ used: G, waits: true })
      expect(diskOf('p9m-a', '/none', disks({}, false))).toEqual(diskOf('p9m-a', '/none'))
      expect(diskOf('p9m-a', '/none')).not.toHaveProperty('waits')
    })
    it('it is not measured', async () => {
      const measure = vi.fn(async () => ({ docker_data: G }))
      await measureOnce({ list: async () => ['p9m-a', 'p9m-old'].map(name => ({ name, status: 'running' })), measure, counted: n => n === 'p9m-a', now: () => t0 })
      expect(measure.mock.calls.map(c => (c as unknown[])[0])).toEqual(['p9m-old'])
    })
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
    const layers = vi.fn(async (n: string) => (n === 'p9m-a' ? 10 * M : 3 * M))
    const measure = async (n: string): Promise<Record<string, number>> => (n === 'p9m-a' ? { docker_data: 143 * M, sandbox_root: 900 * M } : { docker_data: G })
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'exited' }], measure, layers, now: () => t0 })
    expect(diskOf('p9m-a', '/none')).toMatchObject({ used: 1053 * M, parts: { docker_data: 143 * M, sandbox_root: 900 * M, containers: 10 * M } })
    expect(diskOf('p9m-b', '/none')).toMatchObject({ used: G + 3 * M, parts: { docker_data: G, containers: 3 * M } })
  })

  it('asks for the writable layers only of what it measures', async () => {
    const layers = vi.fn(async (_: string) => 0)
    const deps = { list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers }
    await measureOnce({ ...deps, now: () => t0 })
    await measureOnce({ ...deps, now: () => later(1) })
    expect(layers).toHaveBeenCalledTimes(1)
  })

  it('a sandbox without containers has 0 for them; layers that cannot be read leave them out', async () => {
    await measureOnce({ list: async () => [{ name: 'p9m-a', status: 'exited' }], measure: async () => ({ docker_data: G }), layers: async () => 0, now: () => t0 })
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

describe('measureVolumes', () => {
  beforeEach(() => { fake.created = []; fake.removed = 0; fake.status = 0; fake.on = {}; fake.steps = [] })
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

  it('gets at most half a core', async () => {
    fake.volumes = [vol('p9m-a', 'docker_data')]
    fake.logs = '12\t/d/p9m-a_docker_data\n'
    await measureVolumes('p9m-a')
    expect(fake.created[0]).toMatchObject({ HostConfig: { NanoCpus: 500_000_000 } })
  })

  describe('after 30 minutes', () => {
    const list = async () => [{ name: 'p9m-a', status: 'running' }]
    let errors: string[] = []
    beforeEach(() => {
      _resetDiskUsage()
      errors = []
      vi.useFakeTimers()
      vi.spyOn(console, 'error').mockImplementation((...said) => { errors.push(said.join(' ')) })
      return () => { vi.useRealTimers(); vi.mocked(console.error).mockRestore() }
    })

    it('it is stopped', async () => {
      fake.volumes = [vol('p9m-a', 'docker_data')]
      fake.on.wait = () => new Promise(() => {})
      const round = measureOnce({ list, measure: measureVolumes })
      await vi.advanceTimersByTimeAsync(30 * MIN - 1000)
      expect([errors, fake.removed]).toEqual([[], 0])
      await vi.advanceTimersByTimeAsync(2000)
      await round
      expect([errors, fake.removed]).toEqual([['[disk] p9m-a: cannot measure: it took longer than 30m'], 1])
    })
    it("the sizes of its containers included: then the volumes count alone, and the next round is not held up", async () => {
      const measure = () => new Promise<Record<string, number>>(r => { setTimeout(() => r({ docker_data: G }), 20 * MIN) })
      let over = false
      const round = measureOnce({ list, measure, layers: () => new Promise(() => {}) }).then(() => { over = true })
      await vi.advanceTimersByTimeAsync(30 * MIN - 1000)
      expect(over).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(over).toBe(true)
      await round
      expect(errors).toEqual(["[disk] p9m-a: cannot read its containers' sizes: it took longer than 30m"])
      expect(diskOf('p9m-a', '/none').parts).toEqual({ docker_data: G })
    })
  })

  describe('ended', () => {
    const held = (step: Step) => { let go!: () => void; const p = new Promise<void>(r => { go = r }); fake.on[step] = () => p; return () => go() }
    beforeEach(() => { fake.volumes = [vol('p9m-a', 'docker_data')]; fake.logs = '12\t/d/p9m-a_docker_data\n' })
    const run = () => {
      const abort = new AbortController()
      const over = expect(measureVolumes('p9m-a', abort.signal)).rejects.toThrow('ended')
      return { over, end: () => abort.abort(new Error('ended')) }
    }

    it.each<[Step, string[]]>([['create', ['create', 'remove']], ['start', ['create', 'start', 'remove']]])('while Docker still does its %s: it is removed once that is through', async (step, steps) => {
      const go = held(step)
      const { over, end } = run()
      await vi.waitFor(() => expect(fake.steps).toContain(step))
      end()
      await new Promise(r => setTimeout(r, 5))
      expect(fake.steps).not.toContain('remove')
      go()
      await over
      expect(fake.steps).toEqual(steps)
    })
    it('while it measures: it is removed at once, and over only once it is gone', async () => {
      held('wait')
      const removed = held('remove')
      const { over, end } = run()
      await vi.waitFor(() => expect(fake.steps).toContain('wait'))
      let done = false
      void over.then(() => { done = true })
      end()
      await vi.waitFor(() => expect(fake.steps).toContain('remove'))
      expect(done).toBe(false)
      removed()
      await over
    })
    it('before its container is made: none is', async () => {
      const { over, end } = run()
      end()
      await over
      expect(fake.created).toEqual([])
    })
  })

  it('a container Docker did not remove is said once and tried again: in each round, and for who needs its volumes', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.volumes = [vol('p9m-a', 'docker_data')]
    fake.logs = '12\t/d/p9m-a_docker_data\n'
    fake.on.remove = async () => { throw new Error('Docker is busy') }
    await measureVolumes('p9m-a')
    const tries = () => fake.steps.filter(s => s === 'remove').length
    const nothing = { list: async () => [], measure: async () => ({}) }
    await measureOnce(nothing)
    await measurementDone('p9m-b') // another's
    await measurementDone('p9m-a')
    expect(tries()).toBe(3)
    expect(errors).toHaveBeenCalledTimes(1)
    fake.on.remove = async () => { throw Object.assign(new Error('no such container'), { statusCode: 404 }) }
    await measureOnce(nothing)
    await measureOnce(nothing)
    expect(tries()).toBe(4) // gone: that is enough
    errors.mockRestore()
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
