import { describe, it, expect, vi } from 'vitest'
import { createSessionWatch, longStopped, startNeverSleeping, companionsOf, COMPANION_GRACE_MS, PARTIAL_TRIES, type SessionWatchDeps } from '../../services/sessionWatch'

const STARTED = '2026-10-09T08:09:29Z'
/** The containers of p9m-a, each with its session */
const WHOLE = new Set(['p9m-a', 'p9m-a-frps', 'p9m-a-socat'])

function watch(over: Partial<SessionWatchDeps> = {}) {
  const deps: SessionWatchDeps = {
    running: vi.fn(async () => [{ name: 'p9m-a', startedAt: STARTED }]),
    sessions: vi.fn(async () => new Map<string, Set<string>>()),
    prime: vi.fn(async () => true),
    stoppedCompanions: vi.fn(async () => []),
    hasGateway: vi.fn(async () => false),
    heal: vi.fn(async () => {}),
    stoppedNeverSleep: vi.fn(async () => []),
    start: vi.fn(async () => {}),
    woke: vi.fn(),
    started: vi.fn(async () => {}),
    log: vi.fn(),
    ...over,
  }
  return { deps, w: createSessionWatch(deps) }
}

describe('session watch: a sandbox that started has stopped before, so what that stop freed is counted', () => {
  it('once for every start it sees, also of one that Sablier woke', async () => {
    const running = vi.fn()
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: STARTED }, { name: 'p9m-b', startedAt: STARTED }])
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: STARTED }])
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: '2026-10-09T08:30:00Z' }, { name: 'p9m-b', startedAt: STARTED }])
    const { deps, w } = watch({ running, sessions: vi.fn(async () => null) })
    for (let i = 0; i < 3; i++) await w.runOnce()
    expect(vi.mocked(deps.started).mock.calls.map(c => c[0])).toEqual(['p9m-a', 'p9m-b', 'p9m-a', 'p9m-b'])
  })
  it('one that fails does not stop the scan', async () => {
    const { deps, w } = watch({ started: vi.fn(async () => { throw new Error('boom') }) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledWith('p9m-a')
  })
})

describe('session watch: a running sandbox without a Sablier session gets one', () => {
  // Started outside p9m (or p9m restarted while opening its session): it would never sleep
  it('opens a session once the sandbox ran without one on two scans in a row', async () => {
    const { deps, w } = watch()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledWith('p9m-a')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('p9m-a'))
  })

  // Sablier is stopping it right now (its session just ran out): a session would wake it again
  it('leaves a sandbox alone that is seen without a session only once', async () => {
    const running = vi.fn()
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: STARTED }])
      .mockResolvedValueOnce([])
    const { deps, w } = watch({ running })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  it('does not count a restart in between as the same run', async () => {
    const running = vi.fn()
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: STARTED }])
      .mockResolvedValueOnce([{ name: 'p9m-a', startedAt: '2026-10-09T08:30:00Z' }])
    const { deps, w } = watch({ running })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  it('leaves a sandbox with a session alone, and forgets it was seen without one', async () => {
    const sessions = vi.fn()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['p9m-a', WHOLE]]))
      .mockResolvedValueOnce(new Map())
    const { deps, w } = watch({ sessions })
    await w.runOnce()
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  // Sablier was not listening to Docker when the sandbox was made (docker-filter had just restarted) and saw only a part
  // of it: the first request opened a session for that part, and the rest would never be stopped
  it.each([
    ['socat only', ['p9m-a-socat']],
    ['all but socat', ['p9m-a', 'p9m-a-frps']],
    ['all but the sandbox itself', ['p9m-a-frps', 'p9m-a-socat']],
  ])('opens it again when only a part of the sandbox has one: %s', async (_, part) => {
    const { deps, w } = watch({ sessions: vi.fn(async () => new Map([['p9m-a', new Set(part)]])) })
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledTimes(1)
    expect(deps.prime).toHaveBeenCalledWith('p9m-a')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('only a part'))
  })

  // A container without Sablier's labels never gets a session: each try renews the others', and would keep it awake
  it('gives up after a few tries, and starts over once the session was whole or the sandbox stopped', async () => {
    const PART = new Map([['p9m-a', new Set(['p9m-a-socat'])]])
    const sessions = vi.fn(async () => PART)
    const running = vi.fn(async () => [{ name: 'p9m-a', startedAt: STARTED }])
    const { deps, w } = watch({ sessions, running })
    const scans = async (n: number) => { for (let i = 0; i < n; i++) await w.runOnce() }
    await scans(20)
    expect(deps.prime).toHaveBeenCalledTimes(PARTIAL_TRIES)
    sessions.mockResolvedValueOnce(new Map([['p9m-a', WHOLE]]))
    await scans(3)
    expect(deps.prime).toHaveBeenCalledTimes(PARTIAL_TRIES + 1)
    await scans(20)
    expect(deps.prime).toHaveBeenCalledTimes(2 * PARTIAL_TRIES)
    running.mockResolvedValueOnce([])
    await scans(3)
    expect(deps.prime).toHaveBeenCalledTimes(2 * PARTIAL_TRIES + 1)
  })

  it('a session Sablier completed by the next scan is left alone', async () => {
    const sessions = vi.fn().mockResolvedValueOnce(new Map([['p9m-a', new Set(['p9m-a-socat'])]])).mockResolvedValue(new Map([['p9m-a', WHOLE]]))
    const { deps, w } = watch({ sessions })
    for (let i = 0; i < 3; i++) await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  // Unreachable Sablier: "no session" cannot be told from "no data", and a session keeps it awake
  it('does nothing while the sessions cannot be read', async () => {
    const { deps, w } = watch({ sessions: vi.fn(async () => null) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  it('opens it once, then waits two scans again if it is still missing', async () => {
    const { deps, w } = watch()
    await w.runOnce()
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledTimes(1)
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledTimes(2)
  })

  it('a failing scan does not throw', async () => {
    const { w } = watch({ running: vi.fn(async () => { throw new Error('docker down') }) })
    await expect(w.runOnce()).resolves.toBeUndefined()
  })
})

// Seen on a host: p9m's start moved a running sandbox to a new image (its container made anew); the session of its frps
// and socat ran out three minutes later and Sablier stopped them, not the new sandbox container. It kept running for
// hours without a router: apps out of reach, never asleep, and every session probe failed.
describe('session watch: a running sandbox whose frps and socat stopped gets them back', () => {
  it('starts them and opens its session, without also probing for a session that cannot open', async () => {
    const { deps, w } = watch({ stoppedCompanions: vi.fn(async () => ['p9m-a-frps', 'p9m-a-socat']) })
    await w.runOnce()
    expect(deps.heal).toHaveBeenCalledWith('p9m-a')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('p9m-a-frps and p9m-a-socat stopped'))
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })

  it('does so even while Sablier\'s sessions cannot be read', async () => {
    const { deps, w } = watch({ sessions: vi.fn(async () => null), stoppedCompanions: vi.fn(async () => ['p9m-a-socat']) })
    await w.runOnce()
    expect(deps.heal).toHaveBeenCalledWith('p9m-a')
  })

  it('leaves a sandbox alone whose frps and socat run', async () => {
    const { deps, w } = watch({ sessions: vi.fn(async () => new Map([['p9m-a', WHOLE]])) })
    await w.runOnce()
    expect(deps.heal).not.toHaveBeenCalled()
  })

  it('a failed start is logged, and the next sandbox is still looked at', async () => {
    const running = vi.fn(async () => [{ name: 'p9m-a', startedAt: STARTED }, { name: 'p9m-b', startedAt: STARTED }])
    const heal = vi.fn(async (n: string) => { if (n === 'p9m-a') throw new Error('boom') })
    const { deps, w } = watch({ running, heal, stoppedCompanions: vi.fn(async () => ['x']) })
    await w.runOnce()
    expect(heal).toHaveBeenCalledWith('p9m-b')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('could not start them: boom'))
  })
})

describe('longStopped', () => {
  const now = Date.parse('2026-12-11T12:00:00Z')
  const ago = (ms: number) => new Date(now - ms).toISOString()
  // A stop under way (p9m's, Sablier's) stops socat and frps first, then waits up to 3 min for the sandbox container
  it('counts only containers stopped for longer than any stop takes, and none that run or are missing', () => {
    expect(longStopped([
      { name: 'old', state: { running: false, finishedAt: ago(COMPANION_GRACE_MS) } },
      { name: 'recent', state: { running: false, finishedAt: ago(COMPANION_GRACE_MS - 1000) } },
      { name: 'up', state: { running: true, finishedAt: ago(3_600_000) } },
      { name: 'gone', state: null },
    ], now)).toEqual(['old'])
  })
})

describe('session watch: a sandbox that never sleeps is started again', () => {
  const site = { name: 'p9m-site', since: '2026-12-11T10:35:54Z' }
  // Stopped by something else than a Sleep (Docker, a host restart, a migration): its address would answer 502
  it('starts it once it was seen stopped on two scans in a row', async () => {
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep: vi.fn(async () => [site]) })
    await w.runOnce()
    expect(deps.start).not.toHaveBeenCalled()
    await w.runOnce()
    expect(deps.start).toHaveBeenCalledWith('p9m-site')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('p9m-site'))
  })

  // A restart stops it for a moment, then starts it: seen once, or stopped anew since, it is left alone
  it('leaves one alone seen stopped only once, or stopped again since', async () => {
    const stoppedNeverSleep = vi.fn()
      .mockResolvedValueOnce([site])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([site])
      .mockResolvedValueOnce([{ ...site, since: '2026-12-12T09:00:00Z' }])
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep })
    for (let i = 0; i < 4; i++) await w.runOnce()
    expect(deps.start).not.toHaveBeenCalled()
  })

  // At its owner's limit, say: the scan goes on, and the same refusal is logged once, not every minute
  it('logs a start that fails once per reason and keeps scanning', async () => {
    const start = vi.fn(async () => { throw new Error('at the limit') })
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep: vi.fn(async () => [site]), start })
    for (let i = 0; i < 4; i++) await w.runOnce()
    expect(start).toHaveBeenCalledTimes(3)
    expect((deps.log as ReturnType<typeof vi.fn>).mock.calls.filter(([m]) => String(m).includes('at the limit'))).toHaveLength(1)
  })

  // The audit log (sandbox.wake, by: session watch): a start that worked, and a failure once per reason, as the log line
  it('says what it started, and a failure once per reason; a limit or a hold: nothing', async () => {
    const start = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('compose start failed'))
      .mockRejectedValueOnce(new Error('compose start failed'))
      .mockRejectedValueOnce(Object.assign(new Error('at the limit'), { code: 'LIMIT' }))
      .mockRejectedValueOnce(Object.assign(new Error('being backed up'), { code: 'HELD' }))
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep: vi.fn(async () => [site]), start })
    for (let i = 0; i < 6; i++) await w.runOnce()
    expect(start).toHaveBeenCalledTimes(5)
    expect(vi.mocked(deps.woke).mock.calls).toEqual([['p9m-site', true], ['p9m-site', false]])
  })

  it('a woke that throws does not stop the scan', async () => {
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep: vi.fn(async () => [site, { ...site, name: 'p9m-b' }]), woke: vi.fn(() => { throw new Error('audit') }) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.start).toHaveBeenCalledWith('p9m-b')
  })

  it('a start that did not wake it (another path was starting it, or it ran already): no event', async () => {
    const { deps, w } = watch({ running: vi.fn(async () => []), stoppedNeverSleep: vi.fn(async () => [site]), start: vi.fn(async () => false) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.start).toHaveBeenCalled()
    expect(deps.woke).not.toHaveBeenCalled()
  })
})

describe('startNeverSleeping (the session watch\'s start)', () => {
  it('starts only when no other start is under way, with its claim; true when it woke it', async () => {
    const { claimStart, startInProgress } = await import('../../services/startClaim')
    const start = vi.fn(async (_n: string, o: { claim?: unknown }) => { expect(o.claim).toBeTruthy(); expect(startInProgress('p9m-w')).toBe(true); return 'started' as const })
    expect(await startNeverSleeping('p9m-w', start)).toBe(true)
    expect(startInProgress('p9m-w')).toBe(false)
    start.mockResolvedValueOnce('running' as never)
    expect(await startNeverSleeping('p9m-w', start)).toBe(false)
    const other = claimStart('p9m-w')!
    start.mockClear()
    expect(await startNeverSleeping('p9m-w', start)).toBe(false)
    expect(start).not.toHaveBeenCalled()
    other.release()
    start.mockRejectedValueOnce(new Error('boom'))
    await expect(startNeverSleeping('p9m-w', start)).rejects.toThrow('boom')
    expect(startInProgress('p9m-w')).toBe(false)
  })
})

// The egress gateway sleeps and wakes with its sandbox (its Sablier labels): one of the sandbox's members when it has one
describe('session watch: the egress gateway is one of the members', () => {
  const GATED = new Set([...WHOLE, 'p9m-a-egress'])
  it('a sandbox with a gateway: its session covers the gateway too, or it is opened again', async () => {
    const { deps, w } = watch({ hasGateway: vi.fn(async () => true), sessions: vi.fn(async () => new Map([['p9m-a', WHOLE]])) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).toHaveBeenCalledWith('p9m-a')
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('only a part'))
  })
  it('a sandbox with a gateway whose session covers all of it is left alone', async () => {
    const { deps, w } = watch({ hasGateway: vi.fn(async () => true), sessions: vi.fn(async () => new Map([['p9m-a', GATED]])) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })
  it('a sandbox without one is whole without it', async () => {
    const { deps, w } = watch({ sessions: vi.fn(async () => new Map([['p9m-a', WHOLE]])) })
    await w.runOnce()
    await w.runOnce()
    expect(deps.prime).not.toHaveBeenCalled()
  })
  it('the companions started again when stopped for long: frps, socat and the gateway (a missing one is not counted)', () => {
    expect(companionsOf('p9m-a')).toEqual(['p9m-a-frps', 'p9m-a-socat', 'p9m-a-egress'])
  })
})
