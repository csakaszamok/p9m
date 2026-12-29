import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sandboxMeta } from '../../helpers/sandboxMeta'

const live = [sandboxMeta({ name: 'p9m-a', status: 'running' }), sandboxMeta({ name: 'p9m-b', status: 'exited' })]
const docker = { listManagedContainers: vi.fn(async () => live), getSandboxState: vi.fn(async (name: string) => ({ name, status: 'asked' })), listedSandboxState: vi.fn(async (name: string) => ({ name, status: 'listed' })), containerStats: vi.fn(async (name: string) => ({ of: name })) }
vi.mock('../../../services/docker', () => docker)
const asleep = sandboxMeta({ name: 'p9m-deep', status: 'deep_sleep' })
const deep = { deepSleepingSandboxes: vi.fn(() => [asleep]), deepSleepMeta: vi.fn((name: string) => (name === 'p9m-deep' ? asleep : null)) }
vi.mock('../../../services/deepSleeping', () => deep)
vi.mock('../../../services/usageSampler', () => ({ usageOf: (n: string) => (n === 'p9m-a' ? { cpu: 0.5, memory: 1, memory_limit: 2 } : null) }))
const disks = { hard: true, why: null, at: 't', sandboxes: {} }
vi.mock('../../../services/hardDisk', () => ({ hardDisks: async () => disks }))
vi.mock('../../../services/diskUsage', () => ({ diskOf: (n: string, _path: unknown, counted: unknown) => ({ limit: counted === disks ? 20 : 0, used: n.length }) }))
vi.mock('../../../services/sleepPrune', () => ({ pruneOf: async (n: string) => ({ last: { at: 't', line: n }, total: null }) }))

const { executor } = await import('../../../services/executor')
const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
beforeEach(() => vi.clearAllMocks())

describe('the sandbox reads', () => {
  it('sandboxes.list: those with containers and those in deep sleep', async () => {
    expect(await executor().call(admin, 'sandboxes.list', {})).toEqual([...live, asleep])
    expect(deep.deepSleepingSandboxes).toHaveBeenCalledWith(live)
  })
  it('sandboxes.list with a name: only that one, the others in deep sleep not read', async () => {
    const one = (name: string) => executor().call(admin, 'sandboxes.list', { name })
    expect([await one('p9m-b'), await one('p9m-deep'), await one('p9m-none')]).toEqual([[live[1]], [asleep], []])
    expect(deep.deepSleepingSandboxes).not.toHaveBeenCalled()
  })
  it('sandbox.state: asked afresh, or as the last list showed it', async () => {
    expect(await executor().call(admin, 'sandbox.state', { name: 'p9m-a' })).toEqual({ name: 'p9m-a', status: 'asked' })
    expect(await executor().call(admin, 'sandbox.state', { name: 'p9m-a', listed: true })).toEqual({ name: 'p9m-a', status: 'listed' })
  })
  it('usage and disk for each name; stats and the prunes for one', async () => {
    const names = ['p9m-a', 'p9m-bb']
    expect(await executor().call(admin, 'sandbox.usage', { names: ['p9m-a', 'p9m-b'] })).toEqual({ 'p9m-a': { cpu: 0.5, memory: 1, memory_limit: 2 }, 'p9m-b': null })
    expect(await executor().call(admin, 'sandbox.disk', { names })).toEqual({ 'p9m-a': { limit: 20, used: 5 }, 'p9m-bb': { limit: 20, used: 6 } })
    expect(await executor().call(admin, 'sandbox.stats', { name: 'p9m-a' })).toEqual({ of: 'p9m-a' })
    expect(await executor().call(admin, 'sandbox.lastPrune', { name: 'p9m-a' })).toEqual({ last: { at: 't', line: 'p9m-a' }, total: null })
  })
})
