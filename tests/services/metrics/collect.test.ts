import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type CollectDeps } from '../../../services/metrics/collect'
import { renderMetrics } from '../../../services/metrics/text'

const G = 1024 ** 3
let now = 0
const live = [
  { name: 'p9m-a', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-b', owner: 'bob@example.com', status: 'creating' },
  { name: 'p9m-c', owner: 'alice@example.com', status: 'exited' },
  { name: 'p9m-d', owner: 'alice@example.com', status: 'deep_sleep' },
]
const deps = (over: Partial<CollectDeps> = {}) => ({
  list: vi.fn(async () => live),
  usage: vi.fn(async () => ({ 'p9m-a': { cpu: 0.25, memory: 2 * G } })),
  disk: vi.fn(async () => ({ 'p9m-a': { used: 5 * G, limit: 20 * G, over: false }, 'p9m-c': { used: 30 * G, limit: 20 * G, over: true }, 'p9m-d': { used: null, limit: 20 * G, over: false } })),
  host: vi.fn(async () => ({ cpus: 8, memory: 32 * G })),
  limitsOf: vi.fn(() => ({ cpus: 2, memory: 4 * G })),
  serverLimit: () => 200,
  named: false,
  now: () => now,
  log: vi.fn(),
  ...over,
}) satisfies CollectDeps
const text = (c: ReturnType<typeof createCollector>) => renderMetrics(c.families())
beforeEach(() => { now = 1_800_000_000_000 })

describe('the collector', () => {
  it('counts the sandboxes by state: one being created takes a place already', async () => {
    const c = createCollector(deps())
    await c.sandboxes()
    for (const l of ['p9m_sandboxes{state="running"} 2', 'p9m_sandboxes{state="asleep"} 1', 'p9m_sandboxes{state="deep_sleep"} 1', 'p9m_sandboxes_running_limit 200']) expect(text(c)).toContain(`\n${l}\n`)
  })
  it('a server without a limit names none', async () => {
    const c = createCollector(deps({ serverLimit: () => null }))
    await c.sandboxes()
    expect(text(c)).not.toContain('p9m_sandboxes_running_limit')
  })
  it('sums CPU and memory: used, reserved, and what the host has', async () => {
    const c = createCollector(deps())
    await c.sandboxes()
    for (const l of ['p9m_sandboxes_cpu_used_cores 0.25', 'p9m_sandboxes_cpu_reserved_cores 2', 'p9m_host_cpu_cores 8', `p9m_sandboxes_memory_used_bytes ${2 * G}`, `p9m_sandboxes_memory_reserved_bytes ${4 * G}`, `p9m_host_memory_bytes ${32 * G}`]) expect(text(c)).toContain(`\n${l}\n`)
  })
  it('sums the disk of all, asleep ones too, and counts those over their limit', async () => {
    const d = deps(), c = createCollector(d)
    await c.disk()
    expect(d.disk).toHaveBeenCalledWith(['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d'])
    expect(text(c)).toContain(`\np9m_sandboxes_disk_used_bytes ${35 * G}\n`)
    expect(text(c)).toContain('\np9m_sandboxes_over_disk_limit 1\n')
  })
  it('asks nobody anything when its values are read', async () => {
    const d = deps(), c = createCollector(d)
    await c.sandboxes(); await c.disk()
    const calls = () => [d.list, d.usage, d.disk, d.host, d.limitsOf].map(f => vi.mocked(f as () => unknown).mock.calls.length)
    const before = calls()
    for (let i = 0; i < 5; i++) text(c)
    expect(calls()).toEqual(before)
  })
  it('says whose nothing is, and names no sandbox, unless it is asked to', async () => {
    const c = createCollector(deps())
    await c.sandboxes(); await c.disk()
    expect(text(c)).not.toMatch(/p9m-[a-d]|example\.com/)
  })
  it('named: each running one by its name alone, what is not known left out', async () => {
    const c = createCollector(deps({ named: true }))
    await c.sandboxes(); await c.disk()
    for (const l of ['p9m_sandbox_cpu_used_cores{sandbox="p9m-a"} 0.25', 'p9m_sandbox_cpu_limit_cores{sandbox="p9m-a"} 2', `p9m_sandbox_memory_used_bytes{sandbox="p9m-a"} ${2 * G}`, `p9m_sandbox_memory_limit_bytes{sandbox="p9m-a"} ${4 * G}`,
      `p9m_sandbox_disk_used_bytes{sandbox="p9m-a"} ${5 * G}`, `p9m_sandbox_disk_limit_bytes{sandbox="p9m-a"} ${20 * G}`]) expect(text(c)).toContain(`\n${l}\n`)
    expect(text(c)).not.toMatch(/p9m-[b-d]|example\.com/)
  })
  it('one whose use is not measured yet has no value, not a 0', async () => {
    const c = createCollector(deps({ named: true, usage: async () => ({ 'p9m-a': null }) }))
    await c.sandboxes()
    expect(text(c)).not.toContain('p9m_sandbox_cpu_used_cores')
    expect(text(c)).toContain('p9m_sandbox_cpu_limit_cores{sandbox="p9m-a"} 2')
  })
  it('reads the limits, which are files, once a minute and not in every round', async () => {
    const d = deps(), c = createCollector(d)
    await c.sandboxes(); await c.sandboxes()
    expect(d.limitsOf).toHaveBeenCalledTimes(1)
    now += 60_000
    await c.sandboxes()
    expect(d.limitsOf).toHaveBeenCalledTimes(2)
  })
})

describe('a round that fails', () => {
  it('nothing collected yet: says so, and gives no values', () => {
    const t = text(createCollector(deps()))
    expect(t).toContain('p9m_metrics_collect_success{part="sandboxes"} 0\np9m_metrics_collect_success{part="disk"} 0\n')
    expect(t).not.toMatch(/p9m_sandboxes|p9m_host|timestamp/)
  })
  it('keeps the last values for two minutes, then gives none: an old number looks like a good one', async () => {
    const d = deps(), c = createCollector(d)
    await c.sandboxes()
    vi.mocked(d.list).mockRejectedValue(new Error('the executor is away'))
    now += 15_000
    await c.sandboxes()
    expect(text(c)).toContain('p9m_metrics_collect_success{part="sandboxes"} 0\n')
    expect(text(c)).toContain('p9m_metrics_last_success_timestamp_seconds{part="sandboxes"} 1800000000\n')
    expect(text(c)).toContain('p9m_sandboxes{state="running"} 2\n')
    now += 120_000
    expect(text(c)).not.toContain('p9m_sandboxes{')
    expect(text(c)).toContain('p9m_metrics_last_success_timestamp_seconds{part="sandboxes"} 1800000000\n')
  })
  it('is logged when it begins and when it is over, not each time', async () => {
    const d = deps(), c = createCollector(d)
    vi.mocked(d.list).mockRejectedValue(new Error('the executor is away'))
    for (let i = 0; i < 4; i++) await c.sandboxes()
    expect(d.log).toHaveBeenCalledTimes(1)
    vi.mocked(d.list).mockResolvedValue(live)
    await c.sandboxes(); await c.sandboxes()
    expect(d.log).toHaveBeenCalledTimes(2)
  })
  it('one that hangs: no second beside it, and no success once its values are old', async () => {
    const d = deps(), c = createCollector(d)
    await c.sandboxes()
    vi.mocked(d.list).mockReturnValue(new Promise(() => {}))
    void c.sandboxes(); void c.sandboxes()
    expect(d.list).toHaveBeenCalledTimes(2)
    now += 121_000
    expect(text(c)).toContain('p9m_metrics_collect_success{part="sandboxes"} 0\n')
  })
})
