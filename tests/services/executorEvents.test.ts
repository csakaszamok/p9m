import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../services/sleepSession', () => ({ primeRun: vi.fn(async () => true), removeDynamicConfig: vi.fn() }))
vi.mock('../../services/lockWatch', () => ({ lockWatch: { look: vi.fn(async () => {}) } }))

const { applyEvent, applySnapshot, knowIncarnation, startExecutorEvents } = await import('../../services/executorEvents')
const { primeRun, removeDynamicConfig } = await import('../../services/sleepSession')
const { lockWatch } = await import('../../services/lockWatch')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
import type { DrainAnswer, Envelope } from '../../services/executor/events'

let seq = 0
const ev = (kind: Envelope['kind'], name: string, incarnation: string, more: Partial<Envelope> = {}): Envelope =>
  ({ v: 1, kind, eventId: `e${++seq}`, boot: 'b', seq, at: new Date().toISOString(), name, incarnation, ...more })

beforeEach(() => { vi.mocked(primeRun).mockClear(); vi.mocked(removeDynamicConfig).mockReset(); vi.mocked(lockWatch.look).mockClear() })

describe('applying an event', () => {
  it('a start opens the session of that run', async () => {
    await applyEvent(ev('sandbox.started', 'p9m-a1', 'i1', { revision: 'r1' }))
    expect(primeRun).toHaveBeenCalledWith('p9m-a1', { incarnation: 'i1', revision: 'r1' })
  })
  it('a stop drops its route and lets the lock watch look', async () => {
    await applyEvent(ev('sandbox.stopped', 'p9m-a2', 'i2'))
    expect(removeDynamicConfig).toHaveBeenCalledWith('p9m-a2')
    expect(lockWatch.look).toHaveBeenCalledWith('p9m-a2')
  })
  it('a stop of an earlier sandbox of the name does nothing to the new one', async () => {
    knowIncarnation('p9m-a3', 'new')
    await applyEvent(ev('sandbox.stopped', 'p9m-a3', 'old'))
    expect(removeDynamicConfig).not.toHaveBeenCalled()
    await applySnapshot({ running: [{ name: 'p9m-a3', incarnation: 'newer', revision: 'r' }] })
    await applyEvent(ev('sandbox.stopped', 'p9m-a3', 'new'))
    expect(removeDynamicConfig).not.toHaveBeenCalled()
  })
})

describe('the worker', () => {
  let stop: (() => Promise<void>) | null = null
  afterEach(async () => { await stop?.(); stop = null })

  function fakeExecutor(answers: Array<DrainAnswer | Error>) {
    const calls: unknown[] = []
    const drain = vi.fn(async (_c: unknown, args: unknown, opts?: { signal?: AbortSignal }) => {
      calls.push(args)
      const next = answers.shift()
      if (next instanceof Error) throw next
      if (next) return next
      return new Promise<never>((_r, reject) => opts?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    })
    return { exec: createInProcessExecutor({ 'events.drain': drain as never }), calls, drain }
  }

  it('starts with a snapshot, then drains from where it is, with the event worker as the caller', async () => {
    const { exec, calls, drain } = fakeExecutor([
      { boot: 'b', seq: 4, resync: { running: [] } },
      { boot: 'b', seq: 5, events: [ev('sandbox.stopped', 'p9m-w1', 'i')] },
    ])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls).toHaveLength(3))
    expect(calls.slice(0, 3)).toEqual([{ after: null }, { after: { boot: 'b', seq: 4 } }, { after: { boot: 'b', seq: 5 } }])
    expect(drain.mock.calls[0][0]).toMatchObject({ sub: 'system', task: 'events' })
    await w.idle()
    expect(removeDynamicConfig).toHaveBeenCalledWith('p9m-w1')
  })
  it('a failed apply is tried again, and holds up only its own sandbox, in order', async () => {
    const order: string[] = []
    vi.mocked(removeDynamicConfig).mockImplementation((name: string) => {
      order.push(name)
      if (name === 'p9m-bad' && order.filter(n => n === 'p9m-bad').length < 3) throw new Error('not yet')
    })
    const { exec } = fakeExecutor([{ boot: 'b', seq: 3, events: [ev('sandbox.stopped', 'p9m-bad', 'i'), ev('sandbox.stopped', 'p9m-ok', 'i'), ev('sandbox.stopped', 'p9m-bad', 'i')] }])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(order.filter(n => n === 'p9m-bad')).toHaveLength(4))
    expect(order.indexOf('p9m-ok')).toBeLessThan(order.lastIndexOf('p9m-bad'))
    expect(order.slice(-1)).toEqual(['p9m-bad'])
  })
  it('a failed drain is asked again (from the same place)', async () => {
    const { exec, calls } = fakeExecutor([new Error('executor away'), { boot: 'b', seq: 1, resync: { running: [] } }])
    const w = startExecutorEvents(exec, { retryMs: 1 }); stop = w.stop
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(3))
    expect(calls.slice(0, 3)).toEqual([{ after: null }, { after: null }, { after: { boot: 'b', seq: 1 } }])
  })
})
