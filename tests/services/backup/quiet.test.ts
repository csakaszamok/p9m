import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let held: { since: string } | null = null
vi.mock('../../../services/hold', () => ({ holdOf: vi.fn(() => held) }))
vi.mock('../../../services/executor/events', () => ({ announce: vi.fn() }))
vi.mock('../../../services/executor/runs', () => ({ runOf: vi.fn(() => ({ incarnation: 'inc', revision: 'rev' })) }))

const { waitQuiet, quietReceived, announceHoldEnded, activeHolds } = await import('../../../services/backup/quiet')
const { announce } = await import('../../../services/executor/events')
const { inProcessOps } = await import('../../../services/executor/inProcess')
const { systemCaller } = await import('../../../services/executor')
import type { Caller } from '../../../services/executor/types'

beforeEach(() => { vi.useFakeTimers(); vi.mocked(announce).mockClear(); held = { since: 'h1' } })
afterEach(() => { vi.useRealTimers() })

describe("a held sandbox waits for the web's quiet", () => {
  it('announces the hold with its deadline; the quiet for it ends the wait', async () => {
    const quiet = waitQuiet('p9m-q1', 'h1', 60_000)
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sandbox.holding', name: 'p9m-q1', incarnation: 'inc', holdId: 'h1', deadline: expect.any(String) }))
    expect(activeHolds()).toEqual([expect.objectContaining({ name: 'p9m-q1', holdId: 'h1' })])
    expect(quietReceived('p9m-q1', 'h1')).toBe(true)
    expect(await quiet).toBe(true)
    expect(activeHolds()).toEqual([])
  })
  it('a quiet for another hold, another sandbox, or one no longer its hold counts for nothing', async () => {
    const quiet = waitQuiet('p9m-q2', 'h1', 60_000)
    expect(quietReceived('p9m-q2', 'h0')).toBe(false)
    expect(quietReceived('p9m-other', 'h1')).toBe(false)
    held = { since: 'h2' }
    expect(quietReceived('p9m-q2', 'h1')).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await quiet).toBe(false)
  })
  it('none by the deadline: false, and a late quiet counts for nothing', async () => {
    const quiet = waitQuiet('p9m-q3', 'h1', 1000)
    await vi.advanceTimersByTimeAsync(1001)
    expect(await quiet).toBe(false)
    expect(quietReceived('p9m-q3', 'h1')).toBe(false)
  })
  it('the hold ends meanwhile: the wait ends, and the end is announced', async () => {
    const quiet = waitQuiet('p9m-q4', 'h1', 60_000)
    announceHoldEnded('p9m-q4', 'h1')
    expect(await quiet).toBe(false)
    expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sandbox.holdEnded', name: 'p9m-q4', holdId: 'h1' }))
  })
})

describe('sandbox.quiet', () => {
  const quiet = inProcessOps['sandbox.quiet']
  it('only the event worker may send it', async () => {
    for (const caller of [{ sub: 'admin', role: 'admin', via: 'admin-token' }, { sub: 'u@x', role: 'user', via: 'session' }, systemCaller('backup')] as Caller[]) {
      await expect(quiet(caller, { name: 'p9m-q5', holdId: 'h1' })).rejects.toMatchObject({ status: 403, rule: 'only the event worker' })
    }
  })
  it("the worker's: counted for the hold waited for", async () => {
    const wait = waitQuiet('p9m-q6', 'h1', 60_000)
    expect(await quiet(systemCaller('events'), { name: 'p9m-q6', holdId: 'h1' })).toEqual({ counted: true })
    expect(await wait).toBe(true)
  })
})
