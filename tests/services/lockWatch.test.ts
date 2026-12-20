import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createLockWatch, type LockWatchDeps } from '../../services/lockWatch'
import type { Busy } from '../../services/executor/types'
import type { Lock } from '../../services/lock'

const A = 'p9m-a'
let locks: Record<string, Lock>
let states: Record<string, string>
let busy: boolean
let held: boolean

/** What the executor's timers.enforceLock does, in short (its own tests: executor/timers.test.ts) */
interface Inside { markAsleep(name: string): void; takeDown(name: string): Promise<void>; statuses(): Promise<Map<string, string>> }

function watch(over: Partial<LockWatchDeps & Inside> = {}) {
  const inside: Inside = {
    markAsleep: vi.fn((n: string) => { locks[n] = { ...locks[n], asleep: true } }),
    takeDown: vi.fn(async (n: string) => { delete states[n] }),
    statuses: vi.fn(async () => new Map(Object.entries(states))),
    ...over,
  }
  const own: LockWatchDeps = {
    locked: vi.fn(() => Object.keys(locks)),
    lockOf: vi.fn((n: string) => locks[n] ?? null),
    states: vi.fn(async () => new Map([...await inside.statuses()].map(([n, status]) => [n, { status }]))),
    underWay: vi.fn(() => busy),
    held: vi.fn(() => held),
    enforce: vi.fn(async (n: string) => {
      const marked = locks[n].asleep === true, status = states[n]
      if (!marked) inside.markAsleep(n)
      if (status !== undefined) await inside.takeDown(n)
      return marked && status === 'running'
    }),
    enforced: vi.fn(),
    log: vi.fn(),
  }
  const deps = { ...own, ...inside, ...over }
  return { deps, w: createLockWatch(deps) }
}
const lock = (asleep = false): Lock => ({ by: 'u@x', role: 'user', at: 'x', ...(asleep ? { asleep: true as const } : {}) })

beforeEach(() => { locks = { [A]: lock() }; states = { [A]: 'running' }; busy = false; held = false })

describe('the lock watch', () => {
  it('nothing locked: Docker is not asked', async () => {
    locks = {}
    const { deps, w } = watch()
    await w.runOnce()
    expect(deps.states).not.toHaveBeenCalled()
  })
  it('a locked one in deep sleep that was seen asleep: nothing to do', async () => {
    locks[A] = lock(true); states = {}
    const { deps, w } = watch()
    await w.runOnce()
    expect(deps.takeDown).not.toHaveBeenCalled()
  })
  it('one that runs is left alone', async () => {
    const { deps, w } = watch()
    for (let i = 0; i < 3; i++) await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
    expect(deps.takeDown).not.toHaveBeenCalled()
  })
  it.each(['exited', 'created'])('seen stopped (%s) twice in a row: asleep from now on, and its containers go', async status => {
    states[A] = status
    const { deps, w } = watch()
    await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.markAsleep).toHaveBeenCalledWith(A)
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
    expect(deps.enforced).not.toHaveBeenCalled()
  })
  it('stopped, running, stopped: not asleep yet', async () => {
    const { deps, w } = watch()
    for (const s of ['exited', 'running', 'exited']) { states[A] = s; await w.runOnce() }
    expect(deps.markAsleep).not.toHaveBeenCalled()
  })
  it('in deep sleep when it was locked: asleep, nothing to take down', async () => {
    states = {}
    const { deps, w } = watch()
    await w.runOnce(); await w.runOnce()
    expect(deps.markAsleep).toHaveBeenCalledWith(A)
    expect(deps.takeDown).not.toHaveBeenCalled()
  })
  it.each(['paused', 'restarting', 'removing'])('%s is not asleep', async status => {
    states[A] = status
    const { deps, w } = watch()
    await w.runOnce(); await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
  })
  // A restart, a backup, a settings change that makes its container anew, a create, a delete
  it('while something is under way, or it is held: not asleep, and what was seen does not count', async () => {
    states[A] = 'exited'
    const { deps, w } = watch()
    await w.runOnce()
    busy = true
    await w.runOnce()
    busy = false; held = true
    await w.runOnce()
    held = false
    await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.markAsleep).toHaveBeenCalledTimes(1)
  })
  it('a start that began while Docker was asked counts as under way', async () => {
    const { deps, w } = watch({ statuses: vi.fn(async () => { busy = true; return new Map([[A, 'exited']]) }) })
    await w.runOnce(); await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
  })
  // Sablier started it past Purgatorium
  it('asleep but running: taken down, and recorded once', async () => {
    locks[A] = lock(true)
    const { deps, w } = watch()
    await w.runOnce(); await w.runOnce()
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
    expect(deps.enforced).toHaveBeenCalledTimes(1)
    expect(deps.enforced).toHaveBeenCalledWith(A)
  })
  it('asleep and held: nothing until the hold ends', async () => {
    locks[A] = lock(true); held = true; states[A] = 'exited'
    const { deps, w } = watch()
    await w.runOnce()
    expect(deps.takeDown).not.toHaveBeenCalled()
    held = false
    await w.runOnce()
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
  })
  it('a Docker error changes nothing; the next round tries again', async () => {
    states[A] = 'exited'
    const { deps, w } = watch()
    await w.runOnce()
    vi.mocked(deps.states).mockRejectedValueOnce(new Error('docker down'))
    await w.runOnce()
    expect(deps.markAsleep).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
  })
  it('one that cannot be taken down does not keep the others waiting, is logged once, and is tried again', async () => {
    locks = { [A]: lock(true), 'p9m-b': lock(true) }; states = { [A]: 'exited', 'p9m-b': 'exited' }
    const takeDown = vi.fn(async (n: string) => { if (n === A) throw new Error('no'); delete states[n] })
    const { deps, w } = watch({ takeDown })
    await w.runOnce(); await w.runOnce()
    expect(takeDown.mock.calls.map(c => c[0])).toEqual([A, 'p9m-b', A])
    expect(vi.mocked(deps.log).mock.calls.filter(c => c[0].includes('no'))).toHaveLength(1)
  })
  it('one being taken down is not taken down twice, and the others are looked at meanwhile', async () => {
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    locks[A] = lock(true)
    const { deps, w } = watch({ takeDown: vi.fn((n: string) => n === A ? gate : Promise.resolve()) })
    const first = w.runOnce()
    await vi.waitFor(() => expect(deps.takeDown).toHaveBeenCalled())
    locks['p9m-b'] = lock(true); states['p9m-b'] = 'running'
    const second = w.runOnce()
    await vi.waitFor(() => expect(deps.enforced).toHaveBeenCalledWith('p9m-b'))
    expect(vi.mocked(deps.takeDown).mock.calls.map(c => c[0])).toEqual([A, 'p9m-b'])
    go(); await Promise.all([first, second])
  })
  it('rounds do not pile up while Docker does not answer', async () => {
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    const { deps, w } = watch({ statuses: vi.fn(async () => { await gate; return new Map([[A, 'running']]) }) })
    const first = w.runOnce()
    await w.runOnce()
    expect(deps.statuses).toHaveBeenCalledTimes(1)
    go(); await first
  })
  it('a mark that cannot be written (a full disk) is tried again', async () => {
    states[A] = 'exited'
    const { deps, w } = watch()
    vi.mocked(deps.markAsleep).mockImplementationOnce(() => { throw new Error('ENOSPC') })
    await w.runOnce(); await w.runOnce()
    expect(deps.takeDown).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
  })
  it('settled: once what it does with the sandbox has ended', async () => {
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    locks[A] = lock(true)
    const { deps, w } = watch({ takeDown: vi.fn(() => gate) })
    const round = w.runOnce()
    await vi.waitFor(() => expect(deps.takeDown).toHaveBeenCalled())
    let settled = false
    const s = w.settled(A).then(() => { settled = true })
    await w.settled('p9m-b')
    expect(settled).toBe(false)
    go(); await Promise.all([s, round])
    expect(settled).toBe(true)
  })
  it('unlocked while Docker was asked: left alone', async () => {
    locks[A] = lock(true)
    const { deps, w } = watch({ statuses: vi.fn(async () => { locks = {}; return new Map([[A, 'running']]) }) })
    await w.runOnce()
    expect(deps.takeDown).not.toHaveBeenCalled()
  })
  // Sleep or Deep sleep by hand, or Lock on one that sleeps
  it('look: one sandbox at once, where one sighting is enough', async () => {
    states[A] = 'exited'
    const { deps, w } = watch()
    await w.look(A)
    expect(deps.markAsleep).toHaveBeenCalledWith(A)
    expect(deps.takeDown).toHaveBeenCalledTimes(1)
  })
  it.each([{ creating: true }, { starting: true }, { starting: 'asleep' }, { removing: true }, { startUnderWay: true }] as Busy[])('what the executor says is under way (%o): not asleep, and what was seen does not count', async doing => {
    states[A] = 'exited'
    let says: Busy | undefined
    const { deps, w } = watch({ states: vi.fn(async () => new Map([[A, { status: states[A], busy: says }]])) })
    await w.runOnce()
    says = doing
    await w.runOnce(); await w.look(A)
    says = { wokenAt: 1 }
    await w.runOnce()
    expect(deps.enforce).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.enforce).toHaveBeenCalledTimes(1)
  })
  it('one listed as in deep sleep has no containers: marked, and not asked for again', async () => {
    states = {}
    const { deps, w } = watch({ states: vi.fn(async () => new Map([[A, { status: 'deep_sleep' }]])) })
    for (let i = 0; i < 4; i++) await w.runOnce()
    expect(deps.enforce).toHaveBeenCalledTimes(1)
  })
  it('look: never throws', async () => {
    const { w } = watch({ statuses: vi.fn(async () => { throw new Error('docker down') }) })
    await expect(w.look(A)).resolves.toBeUndefined()
  })
})
