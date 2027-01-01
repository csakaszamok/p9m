import { describe, expect, it, vi } from 'vitest'
import { createWorkWatch, DEFAULT_MAX_MS, someoneAtTerminal, workAwakeMs } from '../../services/workWatch'

const H = 3_600_000
function setup(maxMs = 12 * H) {
  const at = { now: 1_000_000_000_000 }
  const ends = new Map<string, number>()
  const working = vi.fn(async (_: string) => true), open = vi.fn((_: string) => false), keepAwake = vi.fn(async (_: string) => true), log = vi.fn()
  const w = createWorkWatch(maxMs, { expiries: async () => ends, inUse: async name => ({ working: await working(name), open: open(name) }), keepAwake, log, now: () => at.now })
  /** Falls asleep in s seconds */
  const inS = (name: string, s: number) => ends.set(name, at.now / 1000 + s)
  return { at, ends, working, open, keepAwake, log, w, inS }
}

describe('a sandbox where something works', () => {
  it('stays awake; it is asked only shortly before it would fall asleep', async () => {
    const t = setup()
    t.inS('p9m-a1', 600); t.inS('p9m-a2', 60); t.inS('p9m-a3', -5)
    await t.w.runOnce()
    expect(t.working.mock.calls).toEqual([['p9m-a2']])
    expect(t.keepAwake.mock.calls).toEqual([['p9m-a2']])
  })
  it('where nothing works, or that cannot be asked: falls asleep, and the others are not held up', async () => {
    const t = setup()
    for (const n of ['p9m-b1', 'p9m-b2', 'p9m-b3']) t.inS(n, 30)
    t.working.mockImplementation(async n => { if (n === 'p9m-b2') throw new Error('no'); return n === 'p9m-b3' })
    await t.w.runOnce()
    expect(t.keepAwake.mock.calls).toEqual([['p9m-b3']])
  })
  it('at most so long with nobody at its terminal; somebody there begins it again; said once', async () => {
    const t = setup(2 * H)
    const round = async () => { t.inS('p9m-c', 60); t.keepAwake.mockClear(); await t.w.runOnce(); return t.keepAwake.mock.calls.length }
    expect(await round()).toBe(1)
    t.at.now += 1.9 * H
    expect(await round()).toBe(1)
    expect(t.log).toHaveBeenCalledTimes(1)
    t.at.now += 0.2 * H
    expect(await round()).toBe(0)
    someoneAtTerminal('p9m-c')
    expect(await round()).toBe(1)
    // It slept: the next time is a new one
    t.at.now += 3 * H
    t.ends.clear()
    await t.w.runOnce()
    expect(await round()).toBe(1)
  })
  it('somebody has it open: awake however long, and the time begins after that', async () => {
    const t = setup(2 * H)
    const round = async () => { t.inS('p9m-d', 60); t.keepAwake.mockClear(); await t.w.runOnce(); return t.keepAwake.mock.calls.length }
    expect(await round()).toBe(1)
    t.open.mockReturnValue(true); t.working.mockResolvedValue(false)
    t.at.now += 5 * H
    expect(await round()).toBe(1)
    t.open.mockReturnValue(false); t.working.mockResolvedValue(true)
    t.at.now += H
    expect(await round()).toBe(1)
    t.at.now += 2.5 * H
    expect(await round()).toBe(0)
  })
  it('off: work does not keep it awake, somebody who has it open does', async () => {
    const t = setup(0)
    t.inS('p9m-e', 60)
    await t.w.runOnce()
    expect(t.keepAwake).not.toHaveBeenCalled()
    t.open.mockReturnValue(true)
    await t.w.runOnce()
    expect(t.keepAwake).toHaveBeenCalledOnce()
  })
  it('Sablier not answering: nothing', async () => {
    const keepAwake = vi.fn()
    await createWorkWatch(H, { expiries: async () => null, keepAwake }).runOnce()
    expect(keepAwake).not.toHaveBeenCalled()
  })
})

it('SANDBOX_WORK_AWAKE: 12 h unless given, off, or what is no time said and not taken', () => {
  const warn = vi.fn()
  expect([undefined, '', '3h', '90m', 'off'].map(v => workAwakeMs(v ?? '', warn))).toEqual([DEFAULT_MAX_MS, DEFAULT_MAX_MS, 3 * H, 1.5 * H, 0])
  expect(warn).not.toHaveBeenCalled()
  expect(workAwakeMs('forever', warn)).toBe(DEFAULT_MAX_MS)
  expect(warn).toHaveBeenCalledOnce()
})
