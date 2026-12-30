import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { asleepSinceIn, lastRunning, rememberLastRunning } from '../../services/lastRunning'
import { noteAsleep, remadeAsleep } from '../../services/executor/remadeAsleep'
import { getSandboxState } from '../../services/docker'
import type { SandboxState } from '../../services/executor/types'

vi.mock('../../services/docker', () => ({ getSandboxState: vi.fn() }))

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lastrun-'))

describe('lastRunning', () => {
  it('a running sandbox: none (it runs now)', () => {
    expect(lastRunning({ status: 'running', finishedAt: '2026-10-01T10:00:00Z' }, dir())).toEqual({ at: null, estimated: false })
  })
  it('asleep: when its container stopped, exactly', () => {
    expect(lastRunning({ status: 'exited', finishedAt: '2026-10-01T10:00:00.123Z' }, dir())).toEqual({ at: '2026-10-01T10:00:00.123Z', estimated: false })
  })
  it('recreated while asleep and never started: about when it last showed its apps, else unknown', () => {
    expect(lastRunning({ status: 'created', finishedAt: '0001-01-01T00:00:00Z' }, dir())).toEqual({ at: null, estimated: false })
    const d = dir()
    fs.writeFileSync(path.join(d, 'apps.json'), '[]')
    const t = new Date('2026-08-15T12:00:00Z')
    fs.utimesSync(path.join(d, 'apps.json'), t, t)
    expect(lastRunning({ status: 'created', finishedAt: '0001-01-01T00:00:00Z' }, d)).toEqual({ at: '2026-08-15T12:00:00.000Z', estimated: true })
  })
  it('deep sleep: what was remembered when it was taken down', () => {
    const d = dir()
    rememberLastRunning(d, '2026-09-01T08:00:00Z')
    expect(lastRunning(null, d)).toEqual({ at: '2026-09-01T08:00:00.000Z', estimated: false })
  })
  it('deep sleep from before this was remembered: about when it last showed its apps', () => {
    const d = dir()
    fs.writeFileSync(path.join(d, 'apps.json'), '[]')
    const t = new Date('2026-08-15T12:00:00Z')
    fs.utimesSync(path.join(d, 'apps.json'), t, t)
    expect(lastRunning(null, d)).toEqual({ at: '2026-08-15T12:00:00.000Z', estimated: true })
  })
  it('deep sleep with nothing to go by: unknown', () => {
    expect(lastRunning(null, dir())).toEqual({ at: null, estimated: false })
  })
})

describe('lastRunningOf', () => {
  it('reads the container state only when the sandbox is not running', async () => {
    const { lastRunningOf } = await import('../../services/lastRunning')
    let asked = 0
    const d = dir()
    const state = async () => { asked++; return { status: 'exited', finishedAt: '2026-10-01T10:00:00Z' } }
    expect(await lastRunningOf('p9m-x', 'running', { state, dir: () => d })).toEqual({ at: null, estimated: false })
    expect(asked).toBe(0)
    expect(await lastRunningOf('p9m-x', 'exited', { state, dir: () => d })).toEqual({ at: '2026-10-01T10:00:00.000Z', estimated: false })
    expect(await lastRunningOf('p9m-x', 'deep_sleep', { state: async () => null, dir: () => d })).toEqual({ at: null, estimated: false })
  })
})

// Docker's own stop time goes with the old container: every upgrade that makes sleeping sandboxes anew began their wait for deep sleep again
describe('made anew while asleep', () => {
  const NEVER = '0001-01-01T00:00:00Z', STOPPED = '2026-10-01T10:00:00.123Z', MADE = '2026-10-05T09:00:00.000000001Z', AGAIN = '2026-10-06T09:00:00.000000002Z'
  const state = (over: Partial<SandboxState>): SandboxState => ({ name: 'p9m-a', status: 'exited', finishedAt: STOPPED, deepSleepAfter: '7d', staleNetwork: false, error: '', createdAt: '2026-09-01T00:00:00Z', ...over })
  /** What Docker says of its container before and after it is made anew */
  const docker = (...states: (SandboxState | null)[]) => { const m = vi.mocked(getSandboxState).mockReset().mockResolvedValue(null); for (const s of states) m.mockResolvedValueOnce(s) }
  const made = (createdAt: string, asleepSince?: string) => state({ status: 'created', finishedAt: NEVER, createdAt, asleepSince })

  it('its new container has slept since the old one stopped, and that is when it last ran', async () => {
    const d = dir()
    docker(state({}), made(MADE))
    await remadeAsleep(d, async () => {})
    expect(asleepSinceIn(d, MADE)).toBe(STOPPED)
    expect(lastRunning(made(MADE, STOPPED), d)).toEqual({ at: STOPPED, estimated: false })
    expect(lastRunning(null, d)).toEqual({ at: STOPPED, estimated: false })
  })
  it('made anew once more: still since then', async () => {
    const d = dir()
    docker(state({}), made(MADE))
    await remadeAsleep(d, async () => {})
    docker(made(MADE, STOPPED), made(AGAIN))
    await remadeAsleep(d, async () => {})
    expect(asleepSinceIn(d, AGAIN)).toBe(STOPPED)
    expect(lastRunning(made(AGAIN, STOPPED), d).at).toBe(STOPPED)
  })
  it('one that an earlier release made anew: at least since its container was made, which is not when it last ran', async () => {
    const d = dir()
    docker(made(MADE), made(AGAIN))
    await remadeAsleep(d, async () => {})
    expect(asleepSinceIn(d, AGAIN)).toBe('2026-10-05T09:00:00.000Z')
    expect(lastRunning(made(AGAIN, '2026-10-05T09:00:00.000Z'), d).at).toBeNull()
    expect(lastRunning(null, d).at).toBeNull()
  })
  it('its containers were taken down first: noted before that', async () => {
    const d = dir()
    docker(state({}))
    await noteAsleep(d)
    docker(null, made(MADE))
    await remadeAsleep(d, async () => {})
    expect(asleepSinceIn(d, MADE)).toBe(STOPPED)
  })
  it('counts for that container only: one a wake made since is not taken down for it', async () => {
    const d = dir()
    docker(state({}), made(MADE))
    await remadeAsleep(d, async () => {})
    expect(asleepSinceIn(d, AGAIN)).toBeUndefined()
    expect(asleepSinceIn(d, undefined)).toBeUndefined()
    // Noted, but never made anew
    const other = dir()
    docker(state({}))
    await noteAsleep(other)
    expect(asleepSinceIn(other, MADE)).toBeUndefined()
  })
  it('a running one is not noted, and a Docker or a folder that does not answer keeps nothing from being made', async () => {
    const d = dir()
    docker(state({ status: 'running' }), state({ status: 'running' }))
    await remadeAsleep(d, async () => {})
    expect(fs.readdirSync(d)).toEqual([])
    vi.mocked(getSandboxState).mockReset().mockRejectedValue(new Error('no Docker'))
    const make = vi.fn(async () => {})
    await remadeAsleep(path.join(d, 'gone'), make)
    expect(make).toHaveBeenCalledTimes(1)
    await expect(remadeAsleep(d, async () => { throw new Error('boom') })).rejects.toThrow('boom')
  })
})
