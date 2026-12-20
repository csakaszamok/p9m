import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createInProcessExecutor } from '../../../services/executor/inProcess'

const state = { name: 'p9m-a', status: 'exited' }
vi.mock('../../../services/docker', () => ({ getSandboxState: vi.fn(async (n: string) => (n === 'p9m-a' ? state : null)), listManagedContainers: vi.fn(async () => [state, { name: 'p9m-b', status: 'running' }]) }))
vi.mock('../../../services/deepSleeping', () => ({ deepSleepingSandboxes: () => [], deepSleepMeta: () => null }))
const underWay = new Set<string>()
vi.mock('../../../services/compose', () => ({ startUnderWay: (p: string) => [...underWay].some(n => p.includes(`/${n}/`)) }))
vi.mock('../../../services/sleptByHand', () => ({ clearSleptByHand: vi.fn() }))
const sys = { sub: 'system', role: 'system', via: 'system', task: 'wake' } as const
const call = createInProcessExecutor()

beforeEach(() => underWay.clear())

describe('busy', () => {
  it('flags come from the executor, not web module state', async () => {
    const own = await import('../../../services/executor/busy')
    own.markCreating('p9m-a')
    try {
      expect((await call.call(sys, 'sandbox.state', { name: 'p9m-a' }))!.busy).toEqual({ creating: true })
      // The web as a process of its own: the same modules loaded anew, with empty flags, and that executor to ask
      vi.resetModules()
      const web = await import('../../../services/executor')
      web.setExecutorForTests(createInProcessExecutor({ 'sandbox.busy': async (_c, { name }) => (await own.busyOf(name)) ?? null }))
      expect((await import('../../../services/executor/busy')).isCreating('p9m-a')).toBe(false)
      const { wakeInProgress } = await import('../../../services/wake')
      expect([await wakeInProgress('p9m-a'), await wakeInProgress('p9m-b')]).toEqual([true, false])
    } finally { own.creatingDone('p9m-a') }
  })
  it('each of them; without containers too (no state), and nothing when nothing is being done', async () => {
    vi.resetModules()
    const { executor } = await import('../../../services/executor')
    const { markWoken } = await import('../../../services/executor/busy')
    const { claimStart } = await import('../../../services/startClaim')
    const { removeOnce } = await import('../../../services/removing')
    const ask = (name: string) => executor().call(sys, 'sandbox.busy', { name })
    expect(await ask('p9m-deep')).toBeNull()
    const claim = claimStart('p9m-deep')!
    expect(await ask('p9m-deep')).toEqual({ starting: true })
    claim.setFrom('deep_sleep'); underWay.add('p9m-deep')
    expect(await ask('p9m-deep')).toEqual({ starting: 'deep_sleep', startUnderWay: true })
    expect(await executor().call(sys, 'sandbox.state', { name: 'p9m-deep' })).toBeNull()
    claim.release(); underWay.clear()
    let gone!: (dir: string) => void
    const removal = removeOnce('p9m-deep', () => new Promise(r => { gone = r }))
    expect(await ask('p9m-deep')).toEqual({ removing: true })
    gone(''); await removal
    const before = Date.now()
    markWoken('p9m-b')
    const list = await executor().call(sys, 'sandboxes.list', {})
    expect(list[0]).not.toHaveProperty('busy')
    expect(list[1].busy!.wokenAt).toBeGreaterThanOrEqual(before)
  })
})
