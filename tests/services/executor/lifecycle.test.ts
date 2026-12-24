import { describe, it, expect, vi, beforeEach } from 'vitest'
import { LockedError } from '../../../services/lock'

const calls: string[] = []
const ops = vi.hoisted(() => ({ startSandbox: vi.fn(), stopSandbox: vi.fn(), restartSandbox: vi.fn(), resumeSandbox: vi.fn() }))
vi.mock('../../../services/executor/sandboxOps', () => ({ sandboxOps: ops }))
vi.mock('../../../services/wake', () => ({
  cancelSablierPrime: vi.fn(async (n: string) => { calls.push(`cancel ${n}`) }),
  sablierStopDone: vi.fn((n: string) => { calls.push(`done ${n}`) }),
  primeSablierSession: vi.fn(async (n: string) => { calls.push(`session ${n}`); return true }),
  quietForHold: vi.fn(async () => {}), holdQuietEnded: vi.fn(), quietHolds: vi.fn(() => []),
  findSandboxDirByHost: vi.fn(() => null),
}))
vi.mock('../../../services/lockWatch', () => ({ lockWatch: { look: vi.fn(async (n: string) => { calls.push(`look ${n}`) }) } }))
vi.mock('../../../services/wakeTimes', () => ({ recordWake: vi.fn((n: string, k: string, ms: number) => { calls.push(`time ${n} ${k} ${ms}`) }) }))
const status: Record<string, string> = {}
vi.mock('../../../services/docker', () => ({ getSandboxState: vi.fn(async (n: string) => (status[n] ? { name: n, status: status[n] } : null)) }))
vi.mock('../../../services/executor/takeDown', () => ({ deepSleepNow: vi.fn(async (n: string) => { calls.push(`deep sleep ${n}`) }), deepSleepIfDue: vi.fn() }))

const { sandboxService } = await import('../../../services/sandbox')
const { executor, systemCaller } = await import('../../../services/executor')
const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const does = (what: string, answer?: unknown) => async (n: string) => { calls.push(`${what} ${n}`); if (answer instanceof Error) throw answer; return answer as never }

beforeEach(() => {
  calls.length = 0
  for (const k of Object.keys(status)) delete status[k]
  ops.stopSandbox.mockReset().mockImplementation(does('stop'))
  ops.startSandbox.mockReset().mockImplementation(does('start', { result: 'started', from: 'asleep', ms: 1200 }))
  ops.restartSandbox.mockReset().mockImplementation(does('restart', { result: 'running' }))
  ops.resumeSandbox.mockReset().mockImplementation(does('resume'))
})

describe('the web around the executor: stop, start, restart', () => {
  // Its route, the lock watch and its session come from the executor's events (tests/services/executorEvents.test.ts)
  it('a stop: its session probes end first, and may run again after it, also when it failed', async () => {
    await sandboxService.stopSandbox(admin, 'p9m-a')
    expect(calls).toEqual(['cancel p9m-a', 'stop p9m-a', 'done p9m-a'])
    calls.length = 0
    ops.stopSandbox.mockImplementation(does('stop', new Error('compose failed')))
    await expect(sandboxService.stopSandbox(admin, 'p9m-a')).rejects.toThrow('compose failed')
    expect(calls).toEqual(['cancel p9m-a', 'stop p9m-a', 'done p9m-a'])
  })
  it('a start: its time is kept; one that ran or another under way: nothing more', async () => {
    expect(await sandboxService.startSandbox(admin, 'p9m-a')).toBe('started')
    expect(calls).toEqual(['start p9m-a', 'time p9m-a sleep 1200'])
    calls.length = 0
    ops.startSandbox.mockImplementation(does('start', { result: 'running' }))
    expect(await sandboxService.startSandbox(admin, 'p9m-a')).toBe('running')
    expect(calls).toEqual(['start p9m-a'])
    calls.length = 0
    ops.startSandbox.mockImplementation(does('start', { result: 'under_way' }))
    expect(await sandboxService.startSandbox(systemCaller('tcp'), 'p9m-a', { unlessUnderWay: true })).toBe('under_way')
    expect(ops.startSandbox).toHaveBeenLastCalledWith('p9m-a', { unlessUnderWay: true })
    expect(calls).toEqual(['start p9m-a'])
  })
  it('a restart ends the session probes while it lasts; a resume is its operation', async () => {
    await sandboxService.restartSandbox(admin, 'p9m-a')
    await sandboxService.resumeSandbox(systemCaller('backup'), 'p9m-a')
    expect(calls).toEqual(['cancel p9m-a', 'restart p9m-a', 'done p9m-a', 'resume p9m-a'])
  })
  it('deep sleep is its operation', async () => {
    await sandboxService.deepSleep(admin, 'p9m-a')
    expect(calls).toEqual(['deep sleep p9m-a'])
  })
  it('a swap: the probes of the one put to sleep end while it lasts', async () => {
    await sandboxService.startSandbox(admin, 'p9m-a', { sleep: 'p9m-b' })
    expect(ops.startSandbox).toHaveBeenCalledWith('p9m-a', { sleep: 'p9m-b' })
    expect(calls).toEqual(['cancel p9m-b', 'start p9m-a', 'done p9m-b', 'time p9m-a sleep 1200'])
  })
  it('a swap that was refused: the other runs on, so its session is opened again; one that stopped it first: nothing (its event)', async () => {
    ops.startSandbox.mockImplementation(does('start', Object.assign(new Error('limit'), { code: 'LIMIT' })))
    status['p9m-b'] = 'running'
    await expect(sandboxService.startSandbox(admin, 'p9m-a', { sleep: 'p9m-b' })).rejects.toMatchObject({ code: 'LIMIT' })
    expect(calls).toEqual(['cancel p9m-b', 'start p9m-a', 'done p9m-b', 'session p9m-b'])
    calls.length = 0
    status['p9m-b'] = 'exited'
    await expect(sandboxService.startSandbox(admin, 'p9m-a', { sleep: 'p9m-b' })).rejects.toThrow('limit')
    expect(calls).toEqual(['cancel p9m-b', 'start p9m-a', 'done p9m-b'])
  })
  it('a refusal reaches the caller as it was thrown', async () => {
    const locked = new LockedError('p9m-a', { by: 'u@x', role: 'user', at: '2026-12-20T10:00:00.000Z' } as never)
    ops.startSandbox.mockImplementation(does('start', locked))
    const err = await sandboxService.startSandbox(admin, 'p9m-a').catch(e => e)
    expect(err).toBeInstanceOf(LockedError)
    expect(err.code).toBe('LOCKED')
    await expect(executor().call(admin, 'sandbox.start', { name: 'p9m-a' })).rejects.toBe(locked)
  })
})
