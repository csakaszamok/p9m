import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Lock } from '../../../services/lock'

const A = 'p9m-a'
let lock: Lock | null
let held: unknown, resuming: unknown
let composing: boolean
let paused: boolean
vi.mock('../../../services/executor/pausedList', async orig => ({ ...(await orig<object>()), isPaused: () => paused }))
vi.mock('../../../services/lock', async orig => ({ ...(await orig<typeof import('../../../services/lock')>()), lockOf: vi.fn(() => lock) }))
vi.mock('../../../services/lockWrite', () => ({ markAsleep: vi.fn(() => { lock = { ...lock!, asleep: true } }) }))
vi.mock('../../../services/hold', async orig => ({ ...(await orig<typeof import('../../../services/hold')>()), holdOf: vi.fn(() => held), resumingOf: vi.fn(() => resuming) }))
vi.mock('../../../services/docker', () => ({ getSandboxState: vi.fn(), containerRunState: vi.fn() }))
vi.mock('../../../services/compose', () => ({ startUnderWay: vi.fn(() => composing), composeStart: vi.fn(async () => {}), composeStop: vi.fn(async () => {}) }))
vi.mock('../../../services/executor/takeDown', () => ({ takeDownNow: vi.fn(async () => {}), deepSleepNow: vi.fn(async () => {}), deepSleepIfDue: vi.fn(async () => {}) }))
vi.mock('../../../services/egress/beforeStart', () => ({ envoyBeforeStart: vi.fn(async () => {}) }))
let note: { renew?: string[] } | null = null
vi.mock('../../../services/egress/moveNote', async orig => ({ ...(await orig<typeof import('../../../services/egress/moveNote')>()), readNote: () => note }))
vi.mock('../../../services/executor/hostRoots', async orig => ({ ...(await orig<object>()), assertMayStart: vi.fn(async () => {}) }))
vi.mock('../../../services/sleepPrune', () => ({ keepLastPrune: vi.fn(async () => {}) }))
vi.mock('../../../services/sandboxPaths', async orig => ({ ...(await orig<typeof import('../../../services/sandboxPaths')>()), sandboxDir: vi.fn(() => '/opt/sandboxes/u/p9m-a'), sandboxParent: () => '/opt/sandboxes/u' }))

const { executor, systemCaller } = await import('../../../services/executor')
const { markAsleep } = await import('../../../services/lockWrite')
const { assertMayStart } = await import('../../../services/executor/hostRoots')
const { containerRunState, getSandboxState } = await import('../../../services/docker')
const { composeStart, composeStop } = await import('../../../services/compose')
const { envoyBeforeStart } = await import('../../../services/egress/beforeStart')
const { deepSleepIfDue, deepSleepNow, takeDownNow } = await import('../../../services/executor/takeDown')
const { keepLastPrune } = await import('../../../services/sleepPrune')
const { claimStart, clearStartClaim } = await import('../../../services/startClaim')
const { creatingDone, markCreating, wokenAtOf } = await import('../../../services/executor/busy')

const enforce = () => executor().call(systemCaller('lock-watch'), 'timers.enforceLock', { name: A })
const is = (status: string | null) => vi.mocked(getSandboxState).mockResolvedValue(status === null ? null : { name: A, status } as never)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  lock = { by: 'u@x', role: 'user', at: 'x' }
  held = resuming = note = null
  composing = paused = false
  is('exited')
})
afterEach(() => { clearStartClaim(A); creatingDone(A) })
const nothingDone = () => { expect(markAsleep).not.toHaveBeenCalled(); expect(takeDownNow).not.toHaveBeenCalled() }

describe('timers.enforceLock', () => {
  it('a locked one that sleeps: marked, and its containers go', async () => {
    expect(await enforce()).toEqual({ enforced: false })
    expect(markAsleep).toHaveBeenCalledExactlyOnceWith(A)
    expect(takeDownNow).toHaveBeenCalledExactlyOnceWith(A)
  })
  it('one that runs although it was marked: taken down, and said', async () => {
    lock!.asleep = true; is('running')
    expect(await enforce()).toEqual({ enforced: true })
    expect(takeDownNow).toHaveBeenCalledExactlyOnceWith(A)
  })
  it('one docker-filter would not let be made again: stopped, its containers stay', async () => {
    const name = 'p9m-internal'
    const ask = () => executor().call(systemCaller('lock-watch'), 'timers.enforceLock', { name })
    expect(await ask()).toEqual({ enforced: false })
    expect(markAsleep).toHaveBeenCalledExactlyOnceWith(name)
    expect(composeStop).not.toHaveBeenCalled()
    is('running')
    expect(await ask()).toEqual({ enforced: true })
    expect(composeStop).toHaveBeenCalledExactlyOnceWith('/opt/sandboxes/u/p9m-internal/docker-compose.yml')
    expect(takeDownNow).not.toHaveBeenCalled()
  })
  it.each(['running', 'paused', 'restarting', 'removing'])('%s, and not marked: left alone', async status => {
    is(status)
    expect(await enforce()).toEqual({ enforced: false })
    nothingDone()
  })
  it('without containers: only marked', async () => {
    is(null)
    expect(await enforce()).toEqual({ enforced: false })
    expect(markAsleep).toHaveBeenCalledTimes(1)
    expect(takeDownNow).not.toHaveBeenCalled()
  })
  const doing: [string, () => void][] = [
    ['a start', () => { claimStart(A) }], ['a create', () => { markCreating(A) }], ['its container being made anew', () => { composing = true }],
    ['a hold', () => { held = { reason: 'backup' } }], ['a start after a hold', () => { resuming = { reason: 'backup' } }],
    ['a stop of the whole server', () => { paused = true }],
  ]
  it.each(doing)('%s under way: nothing, and Docker is not asked', async (_, begin) => {
    begin()
    expect(await enforce()).toEqual({ enforced: false })
    nothingDone()
    expect(getSandboxState).not.toHaveBeenCalled()
  })
  it.each([...doing, ['an unlock', () => { lock = null }] as [string, () => void]])('%s that began while Docker was asked: nothing', async (_, begin) => {
    vi.mocked(getSandboxState).mockImplementation(async () => { begin(); return { name: A, status: 'exited' } as never })
    expect(await enforce()).toEqual({ enforced: false })
    nothingDone()
  })
  it('not locked: nothing', async () => {
    lock = null
    expect(await enforce()).toEqual({ enforced: false })
    nothingDone()
  })
  it('a Docker error or a mark that cannot be written: said, its containers stay', async () => {
    vi.mocked(getSandboxState).mockRejectedValueOnce(new Error('docker down'))
    await expect(enforce()).rejects.toThrow('docker down')
    vi.mocked(markAsleep).mockImplementationOnce(() => { throw new Error('ENOSPC') })
    await expect(enforce()).rejects.toThrow('ENOSPC')
    expect(takeDownNow).not.toHaveBeenCalled()
  })
})

describe('timers.restartCompanions', () => {
  const restart = () => executor().call(systemCaller('session-watch'), 'timers.restartCompanions', { name: A })
  const socatStopped = (at: string) => vi.mocked(containerRunState).mockImplementation(async n => n.endsWith('-egress') ? null : { running: !n.endsWith('-socat'), startedAt: '', finishedAt: at })
  it('starts them once they have been stopped for long, with its gateway rules as they are now', async () => {
    socatStopped('2026-01-01T00:00:00Z')
    expect(await restart()).toEqual({ stopped: ['p9m-a-socat'] })
    expect(composeStart).toHaveBeenCalledExactlyOnceWith('/opt/sandboxes/u/p9m-a/docker-compose.yml')
    expect(vi.mocked(envoyBeforeStart).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeStart).mock.invocationCallOrder[0])
    expect(wokenAtOf(A)).toEqual(expect.any(Number))
  })
  it('its containers may not be started as they are: nothing is', async () => {
    socatStopped('2026-01-01T00:00:00Z')
    vi.mocked(assertMayStart).mockRejectedValueOnce(new Error('It does not start until then'))
    await expect(restart()).rejects.toThrow(/does not start/)
    expect(composeStart).not.toHaveBeenCalled()
  })
  it('the sandbox itself does not run (asleep, or no containers): nothing, its start is the one with the limits', async () => {
    for (const itself of [{ running: false, startedAt: '', finishedAt: '2026-01-01T00:00:00Z' }, null]) {
      vi.mocked(containerRunState).mockImplementation(async n => n === A ? itself : { running: false, startedAt: '', finishedAt: '2026-01-01T00:00:00Z' })
      expect(await restart()).toEqual({ stopped: [] })
    }
    expect(composeStart).not.toHaveBeenCalled()
  })
  it('it stopped, or was held, while its gateway was made ready: nothing', async () => {
    let runs = true
    vi.mocked(containerRunState).mockImplementation(async n => ({ running: n === A && runs, startedAt: '', finishedAt: '2026-01-01T00:00:00Z' }))
    vi.mocked(envoyBeforeStart).mockImplementationOnce(async () => { runs = false })
    expect(await restart()).toEqual({ stopped: [] })
    runs = true
    vi.mocked(envoyBeforeStart).mockImplementationOnce(async () => { held = { reason: 'backup' } })
    expect(await restart()).toEqual({ stopped: [] })
    held = null
    vi.mocked(envoyBeforeStart).mockImplementationOnce(async () => { paused = true }) // a stop of the whole server
    expect(await restart()).toEqual({ stopped: [] })
    expect(composeStart).not.toHaveBeenCalled()
  })
  it('it runs, but was made anew only in part: a missing container is none that stopped, so what is left of it is made; not beside a start of it', async () => {
    vi.mocked(containerRunState).mockImplementation(async n => n === A ? { running: true, startedAt: '', finishedAt: '' } : null)
    expect(await restart()).toEqual({ stopped: [] })
    note = {} // of another move: the next start of Purgatorium
    expect(await restart()).toEqual({ stopped: [] })
    note = { renew: ['socat', 'egress'] }
    const start = claimStart(A)!
    expect(await restart()).toEqual({ stopped: [] })
    start.release()
    composing = true // its containers are being made just now, and the note is that one's
    expect(await restart()).toEqual({ stopped: [] })
    composing = false
    expect(envoyBeforeStart).not.toHaveBeenCalled()
    let claimed: unknown
    vi.mocked(envoyBeforeStart).mockImplementationOnce(async () => { claimed = claimStart(A) })
    expect(await restart()).toEqual({ stopped: [] })
    expect(envoyBeforeStart).toHaveBeenCalledExactlyOnceWith(A)
    expect(claimed).toBeNull()
    expect(composeStart).not.toHaveBeenCalled()
    vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error('no space left'))
    await expect(restart()).rejects.toThrow('no space left')
    claimStart(A)!.release() // let go of
  })
  it("what is left of it cannot be made: said in p9m-executor's log and answered as an error once per reason, then tried in silence", async () => {
    vi.mocked(containerRunState).mockImplementation(async n => n === A ? { running: true, startedAt: '', finishedAt: '' } : null)
    note = { renew: ['socat', 'egress'] }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fails = (id: string) => vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error(`its socat could not be made anew: Conflict. The name is in use by container "${id}"`))
    fails('8976db45aa01')
    await expect(restart()).rejects.toThrow('Conflict')
    // The same, only with the id of the next container
    fails('11112222ffff')
    expect(await restart()).toEqual({ stopped: [] })
    expect(errors.mock.calls.map(c => c[0])).toEqual([expect.stringMatching(/^\[egress\] p9m-a: its socat could not be made anew.*[Tt]ried again every minute/)])
    vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error('no space left'))
    await expect(restart()).rejects.toThrow('no space left')
    expect(errors).toHaveBeenCalledTimes(2)
    // It went through: the next failure is a new one
    expect(await restart()).toEqual({ stopped: [] })
    vi.mocked(envoyBeforeStart).mockRejectedValueOnce(new Error('no space left'))
    await expect(restart()).rejects.toThrow('no space left')
    errors.mockRestore()
  })
  it('a stop just now (one under way), or a held sandbox: nothing', async () => {
    socatStopped(new Date().toISOString())
    expect(await restart()).toEqual({ stopped: [] })
    socatStopped('2026-01-01T00:00:00Z'); held = { reason: 'backup' }
    expect(await restart()).toEqual({ stopped: [] })
    expect(composeStart).not.toHaveBeenCalled()
  })
})

it('timers.keepPrune counts what its last stop freed', async () => {
  await executor().call(systemCaller('session-watch'), 'timers.keepPrune', { name: A })
  expect(keepLastPrune).toHaveBeenCalledExactlyOnceWith(A)
})

it("sandbox.deepSleep: the scheduler's only when its time has come, a user's right away", async () => {
  await executor().call(systemCaller('deep-sleep'), 'sandbox.deepSleep', { name: A, ifDue: true })
  expect(deepSleepIfDue).toHaveBeenCalledExactlyOnceWith(A)
  expect(deepSleepNow).not.toHaveBeenCalled()
  await executor().call({ sub: 'admin', role: 'admin', via: 'admin-token' }, 'sandbox.deepSleep', { name: A })
  expect(deepSleepNow).toHaveBeenCalledExactlyOnceWith(A)
})
