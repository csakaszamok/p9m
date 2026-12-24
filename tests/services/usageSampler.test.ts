import { describe, it, expect, vi } from 'vitest'

vi.mock('../../services/docker', () => ({ listManagedContainers: vi.fn(), containerStats: vi.fn() }))
const { usageFromStats, usageOf, sampleOnce } = await import('../../services/usageSampler')
const docker = await import('../../services/docker')

const stats = (total: number, preTotal: number, sys: number, preSys: number, extra: Record<string, unknown> = {}) => ({
  cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: sys, online_cpus: 20 },
  precpu_stats: { cpu_usage: { total_usage: preTotal }, system_cpu_usage: preSys },
  memory_stats: { usage: 600, limit: 4000, stats: { inactive_file: 100 } },
  ...extra,
})

describe('what is sampled', () => {
  it("the ready sandboxes too, which are nobody's", async () => {
    vi.mocked(docker.listManagedContainers).mockResolvedValue([])
    await sampleOnce()
    expect(docker.listManagedContainers).toHaveBeenCalledWith({ nobodys: true })
  })
})

describe('usageFromStats', () => {
  it('gives CPU in cores and memory without the page cache, as docker stats does', () => {
    // 1e8 ns of the container over 1e9 ns of all 20 CPUs = 0.1 × 20 = 2 cores
    expect(usageFromStats(stats(2e8, 1e8, 2e9, 1e9) as never)).toEqual({ cpu: 2, memory: 500, memory_limit: 4000 })
  })

  it('uses the cgroup v1 field name too, and gives null without a previous sample', () => {
    const v1 = stats(2e8, 1e8, 2e9, 1e9, { memory_stats: { usage: 600, limit: 4000, stats: { total_inactive_file: 200 } } })
    expect(usageFromStats(v1 as never)?.memory).toBe(400)
    expect(usageFromStats(stats(2e8, 0, 2e9, 0) as never)).toBeNull()
  })
})

describe('sampleOnce', () => {
  // A stats call that never answers must not stop sampling for good
  it('gives up on a stats call that hangs, and the others still count', async () => {
    const list = vi.fn(async () => [{ name: 'p9m-hang', status: 'running' }, { name: 'p9m-ok', status: 'running' }])
    const st = vi.fn((n: string) => (n === 'p9m-hang' ? new Promise(() => {}) : Promise.resolve(stats(2e8, 1e8, 2e9, 1e9))))
    const started = Date.now()
    await sampleOnce({ list, stats: st as never, timeoutMs: 50 })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(usageOf('p9m-ok')).toEqual({ cpu: 2, memory: 500, memory_limit: 4000 })
    expect(usageOf('p9m-hang')).toBeNull()
  })

  it('samples running sandboxes, drops stopped ones, and survives one vanishing mid-way', async () => {
    const list = vi.fn()
      .mockResolvedValueOnce([{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'running' }, { name: 'p9m-c', status: 'exited' }])
      .mockResolvedValueOnce([{ name: 'p9m-a', status: 'exited' }])
    const st = vi.fn(async (n: string) => { if (n === 'p9m-b') throw new Error('No such container'); return stats(2e8, 1e8, 2e9, 1e9) })
    await sampleOnce({ list, stats: st as never })
    expect(usageOf('p9m-a')).toEqual({ cpu: 2, memory: 500, memory_limit: 4000 })
    expect(usageOf('p9m-b')).toBeNull()
    expect(usageOf('p9m-c')).toBeNull()
    await sampleOnce({ list, stats: st as never })
    expect(usageOf('p9m-a')).toBeNull() // asleep now
  })

  // Docker's stats of a sysbox sandbox count only its init.scope (the inner dockerd, frpc), not the inner containers
  // in docker/: a sandbox using 2 cores showed 0.02. Its own cgroup, read between two rounds, counts everything.
  it('reads a sandbox from its cgroup between two rounds, not from Docker\'s stats', async () => {
    const list = vi.fn(async () => [{ name: 'p9m-cg', status: 'running', container_id: 'abc' }])
    const st = vi.fn(async () => stats(2e6, 1e6, 2e9, 1e9)) // 0.02 cores
    const readings = [
      { usageUsec: 1_000_000, memory: 2000, memoryMax: 8000 },
      { usageUsec: 20_500_000, memory: 2100, memoryMax: 8000 },
    ]
    const cgroup = vi.fn(() => readings.shift() ?? null)
    let t = 0
    const now = () => t
    await sampleOnce({ list, stats: st as never, cgroup, now })
    expect(usageOf('p9m-cg')).toBeNull() // one reading: no rate yet, and no wrong number from Docker meanwhile
    t = 10_000
    await sampleOnce({ list, stats: st as never, cgroup, now })
    // 19.5 s of CPU over 10 s = 1.95 cores
    expect(usageOf('p9m-cg')).toEqual({ cpu: 1.95, memory: 2100, memory_limit: 8000 })
    expect(st).not.toHaveBeenCalled()
  })

  it('gives the host memory as the limit when the cgroup has none', async () => {
    const list = vi.fn(async () => [{ name: 'p9m-nolimit', status: 'running', container_id: 'def' }])
    const readings = [{ usageUsec: 0, memory: 10, memoryMax: null }, { usageUsec: 0, memory: 10, memoryMax: null }]
    let t = 0
    const deps = { list, stats: vi.fn() as never, cgroup: () => readings.shift() ?? null, now: () => t, hostMemory: () => 32_000 }
    await sampleOnce(deps)
    t = 5000
    await sampleOnce(deps)
    expect(usageOf('p9m-nolimit')).toEqual({ cpu: 0, memory: 10, memory_limit: 32_000 })
  })

  it('falls back to Docker\'s stats where the host cgroups cannot be read', async () => {
    const list = vi.fn(async () => [{ name: 'p9m-fb', status: 'running', container_id: 'ghi' }])
    const st = vi.fn(async () => stats(2e8, 1e8, 2e9, 1e9))
    await sampleOnce({ list, stats: st as never, cgroup: () => null })
    expect(usageOf('p9m-fb')).toEqual({ cpu: 2, memory: 500, memory_limit: 4000 })
  })

  it('starts the rate over after a sandbox stopped and came back', async () => {
    const running = [{ name: 'p9m-re', status: 'running', container_id: 'jkl' }]
    const list = vi.fn()
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce([{ name: 'p9m-re', status: 'exited', container_id: 'jkl' }])
      .mockResolvedValueOnce(running)
    const readings = [{ usageUsec: 9_000_000, memory: 1, memoryMax: 2 }, { usageUsec: 100, memory: 1, memoryMax: 2 }]
    let t = 0
    const deps = { list, stats: vi.fn() as never, cgroup: () => readings.shift() ?? null, now: () => t }
    await sampleOnce(deps)
    t = 10_000
    await sampleOnce(deps)
    t = 20_000
    await sampleOnce(deps)
    // A new container's counter starts at 0: no rate from the old one's reading (it would be negative)
    expect(usageOf('p9m-re')).toBeNull()
  })
})
