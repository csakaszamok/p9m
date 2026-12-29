import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../services/docker', () => ({
  listManagedContainers: vi.fn(),
  getSandboxState: vi.fn()
}))
vi.mock('../../services/executor/busy', async orig => ({ ...(await orig<typeof import('../../services/executor/busy')>()), busyOf: vi.fn(async () => undefined) }))
vi.mock('../../services/deepSleeping', () => ({ deepSleepingSandboxes: () => [], deepSleepMeta: () => null }))
vi.mock('../../services/compose', () => ({ composeDown: vi.fn().mockResolvedValue(undefined), composeStop: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/project', () => ({
  removeProjectContainers: vi.fn().mockResolvedValue(undefined),
  nudgeTraefik: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('../../services/sleepPrune', () => ({ keepLastPrune: vi.fn().mockResolvedValue(undefined), recreateIfSleepPruneChanged: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/executor/innerLink', () => ({ dropInner: vi.fn() }))
vi.mock('../../services/lastRunning', () => ({ rememberLastRunning: vi.fn() }))
vi.mock('../../services/sandboxPaths', async orig => (await import('../helpers/flatSandboxPaths')).flatSandboxPaths(orig))

vi.mock('fs', async (orig) => {
  const actual = await orig<typeof import('fs')>()
  const mocked = { ...actual, existsSync: vi.fn().mockReturnValue(true) }
  return { ...mocked, default: mocked }
})

const folders = vi.hoisted(() => ({ gone: false }))
vi.mock('../../services/executor/refusedStarts', () => ({ foldersGone: () => folders.gone, assertFoldersThere: () => { if (folders.gone) throw new Error('is its disk mounted?') } }))
import { runDeepSleepOnce, deepSleepIntervalMs } from '../../services/deepSleep'
import { isDeepSleepDue } from '../../services/deepSleepDue'
import { deepSleepNow, takeDownNow } from '../../services/executor/takeDown'
import type { SandboxState } from '../../services/executor/types'
import { listManagedContainers, getSandboxState } from '../../services/docker'
import { composeDown, composeStop } from '../../services/compose'
import { nudgeTraefik, removeProjectContainers } from '../../services/project'
import { dropInner } from '../../services/executor/innerLink'
import { sandboxMeta } from '../helpers/sandboxMeta'
import { rememberLastRunning } from '../../services/lastRunning'
import { keepLastPrune } from '../../services/sleepPrune'
import { claimStart, startBeside } from '../../services/startClaim'

const NOW = new Date('2026-10-10T12:00:00Z')
const state = (over: Partial<SandboxState> = {}): SandboxState => ({
  name: 'p9m-a', status: 'exited', finishedAt: '2026-10-03T12:00:00Z', deepSleepAfter: '7d', staleNetwork: false, error: '', ...over
})
const meta = (name: string) => sandboxMeta({ name, status: 'exited' })

describe('isDeepSleepDue', () => {
  it('is due once deep_sleep_after has elapsed since the stop', () => {
    expect(isDeepSleepDue(state(), NOW)).toBe(true)
    expect(isDeepSleepDue(state({ finishedAt: '2026-10-03T12:00:01Z' }), NOW)).toBe(false)
  })

  it('never fires for running, off, unlabeled (pre-feature) or bad FinishedAt', () => {
    expect(isDeepSleepDue(state({ status: 'running' }), NOW)).toBe(false)
    expect(isDeepSleepDue(state({ deepSleepAfter: 'off' }), NOW)).toBe(false)
    expect(isDeepSleepDue(state({ deepSleepAfter: undefined }), NOW)).toBe(false)
    expect(isDeepSleepDue(state({ finishedAt: '0001-01-01T00:00:00Z' }), NOW)).toBe(false)
    expect(isDeepSleepDue(state({ finishedAt: 'garbage' }), NOW)).toBe(false)
  })
})

describe('isDeepSleepDue: made anew while asleep', () => {
  const created = (over: Partial<SandboxState>) => state({ status: 'created', finishedAt: '0001-01-01T00:00:00Z', createdAt: '2026-10-10T11:00:00Z', ...over })
  it('counts from its last run, not from when the new container was made', () => {
    expect(isDeepSleepDue(created({ asleepSince: '2026-10-03T12:00:00Z' }), NOW)).toBe(true)
    expect(isDeepSleepDue(created({ asleepSince: '2026-10-03T12:00:01Z' }), NOW)).toBe(false)
  })
  it('nothing noted: from when the container was made', () => {
    expect(isDeepSleepDue(created({}), NOW)).toBe(false)
    expect(isDeepSleepDue(created({ createdAt: '2026-10-03T12:00:00Z' }), NOW)).toBe(true)
  })
})

describe('isDeepSleepDue: stale network', () => {
  // The Purgatorium stack's `docker compose down` removes traefik-net; an asleep sandbox
  // still points at the old network and can never start again (exit 128).
  it('is due at once for an asleep sandbox whose network is gone, whatever deep_sleep_after says', () => {
    expect(isDeepSleepDue(state({ staleNetwork: true, finishedAt: '2026-10-10T11:59:00Z' }), NOW)).toBe(true)
    expect(isDeepSleepDue(state({ staleNetwork: true, deepSleepAfter: 'off' }), NOW)).toBe(true)
  })

  it('leaves a running sandbox alone', () => {
    expect(isDeepSleepDue(state({ staleNetwork: true, status: 'running' }), NOW)).toBe(false)
  })
})

describe('runDeepSleepOnce', () => {
  beforeEach(() => {
    vi.mocked(composeDown).mockClear()
    vi.mocked(composeDown).mockResolvedValue(undefined)
  })

  it('takes down due sandboxes', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    await runDeepSleepOnce(NOW)
    expect(composeDown).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-a/docker-compose.yml')
  })

  it('nudges Traefik after taking a sandbox down so its stale router is dropped', async () => {
    // Traefik ignores the destroy event of an already-stopped container and would keep
    // routing to the sandbox (404) instead of falling through to Purgatorium's /wake.
    vi.mocked(nudgeTraefik).mockClear()
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    await runDeepSleepOnce(NOW)
    expect(nudgeTraefik).toHaveBeenCalledTimes(1)
    expect(vi.mocked(composeDown).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(nudgeTraefik).mock.invocationCallOrder[0])
  })

  it('none that is being started, whoever began first: its new container may read as asleep for long already', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    const claim = claimStart('p9m-a')!
    await runDeepSleepOnce(NOW)
    claim.release()
    const over = startBeside('p9m-a')
    await runDeepSleepOnce(NOW)
    over()
    expect(composeDown).not.toHaveBeenCalled()
    await runDeepSleepOnce(NOW)
    expect(composeDown).toHaveBeenCalledTimes(1)
  })

  it('a visit waits until it is down, and a second round leaves it alone', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    let visit: unknown
    vi.mocked(composeDown).mockImplementationOnce(async () => { visit = claimStart('p9m-a'); await runDeepSleepOnce(NOW) })
    await runDeepSleepOnce(NOW)
    expect(visit).toBeNull()
    expect(composeDown).toHaveBeenCalledTimes(1)
    const next = claimStart('p9m-a')
    expect(next).not.toBeNull()
    next!.release()
  })

  it('re-checks right before down and skips a sandbox that woke up meanwhile', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState)
      .mockResolvedValueOnce(state())                       // candidate scan
      .mockResolvedValueOnce(state({ status: 'running' }))  // re-check
    await runDeepSleepOnce(NOW)
    expect(composeDown).not.toHaveBeenCalled()
  })

  it('opt/sandboxes was empty at the start, or it has no folder: its containers stay, they are what is started once the disk is back', async () => {
    vi.mocked(removeProjectContainers).mockClear()
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    folders.gone = true
    await runDeepSleepOnce(NOW)
    await expect(takeDownNow('p9m-a')).rejects.toThrow('is its disk mounted?')
    await expect(deepSleepNow('p9m-a')).rejects.toThrow('is its disk mounted?')
    folders.gone = false
    const { sandboxDir } = await import('../../services/sandboxPaths')
    const real = vi.mocked(sandboxDir).getMockImplementation()!
    vi.mocked(sandboxDir).mockImplementation(() => null)
    await runDeepSleepOnce(NOW)
    await expect(takeDownNow('p9m-a')).rejects.toThrow('Sandbox not found')
    vi.mocked(sandboxDir).mockImplementation(real)
    expect(removeProjectContainers).not.toHaveBeenCalled()
  })

  it('keeps going when one sandbox fails', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a'), meta('p9m-b')])
    vi.mocked(getSandboxState).mockImplementation(async name => state({ name }))
    vi.mocked(composeDown).mockRejectedValueOnce(new Error('boom'))
    await runDeepSleepOnce(NOW)
    expect(composeDown).toHaveBeenCalledTimes(2)
  })
})

describe('deepSleepIntervalMs', () => {
  it('defaults to 1m and falls back to it on bad input', () => {
    expect(deepSleepIntervalMs(undefined)).toBe(60_000)
    expect(deepSleepIntervalMs('15s')).toBe(15_000)
    expect(deepSleepIntervalMs('5m')).toBe(300_000)
    expect(deepSleepIntervalMs('7d')).toBe(60_000)
    expect(deepSleepIntervalMs('soon')).toBe(60_000)
  })
})

describe('a sandbox docker-filter would not let be made again', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('is not taken down: not when its time has come, nor on request, which says why and how to move it', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-registry-cache')])
    vi.mocked(getSandboxState).mockResolvedValue(state({ name: 'p9m-registry-cache' }))
    await runDeepSleepOnce(NOW)
    await expect(deepSleepNow('p9m-registry-cache')).rejects.toThrow(/clone-sandbox\.mjs pack p9m-registry-cache/)
    await expect(takeDownNow('p9m-registry-cache')).rejects.toThrow('could not be made again')
    for (const f of [composeDown, composeStop, removeProjectContainers]) expect(f).not.toHaveBeenCalled()
  })
})

describe('deepSleepNow', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('takes the sandbox down right away, running or not, and tells Traefik', async () => {
    // No "is it due" check (the user asked for it): a running sandbox, never due, goes down too
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'running' }))
    await deepSleepNow('p9m-shop')
    expect(composeDown).toHaveBeenCalledWith('/opt/sandboxes/admin/p9m-shop/docker-compose.yml')
    expect(removeProjectContainers).toHaveBeenCalledWith('p9m-shop')
    expect(nudgeTraefik).toHaveBeenCalled()
  })
  it('keeps the last prune line before the containers go', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'running' }))
    await deepSleepNow('p9m-shop')
    expect(keepLastPrune).toHaveBeenCalledWith('p9m-shop')
    expect(vi.mocked(composeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(keepLastPrune).mock.invocationCallOrder[0])
    expect(vi.mocked(keepLastPrune).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeDown).mock.invocationCallOrder[0])
  })
  it('goes down even when the stop failed', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'running' }))
    vi.mocked(composeStop).mockRejectedValueOnce(new Error('stuck'))
    await deepSleepNow('p9m-shop')
    expect(composeDown).toHaveBeenCalled()
  })
  it("the kept connections to its Docker end once it stopped, also when the stop failed", async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'running' }))
    await deepSleepNow('p9m-shop')
    expect(dropInner).toHaveBeenCalledExactlyOnceWith('p9m-shop')
    expect(vi.mocked(composeStop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(dropInner).mock.invocationCallOrder[0])
    vi.mocked(composeStop).mockRejectedValueOnce(new Error('stuck'))
    await deepSleepNow('p9m-shop')
    expect(dropInner).toHaveBeenCalledTimes(2)
  })
  it('goes down even when its state cannot be read', async () => {
    vi.mocked(getSandboxState).mockRejectedValue(new Error('docker down'))
    await deepSleepNow('p9m-shop')
    expect(composeDown).toHaveBeenCalled()
  })
})

describe('deep sleep remembers when the sandbox last ran', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('the scheduler: its stop time, before taking it down', async () => {
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state())
    await runDeepSleepOnce(NOW)
    expect(rememberLastRunning).toHaveBeenCalledWith(expect.stringMatching(/p9m-a$/), '2026-10-03T12:00:00Z')
    expect(vi.mocked(rememberLastRunning).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(composeDown).mock.invocationCallOrder[0])
  })
  it('on request: now if it was running, else its stop time', async () => {
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'running' }))
    const before = Date.now()
    await deepSleepNow('p9m-a')
    const at = Date.parse(vi.mocked(rememberLastRunning).mock.calls[0][1])
    expect(at).toBeGreaterThanOrEqual(before - 1000)
    vi.mocked(getSandboxState).mockResolvedValue(state())
    await deepSleepNow('p9m-a')
    expect(vi.mocked(rememberLastRunning).mock.calls[1][1]).toBe('2026-10-03T12:00:00Z')
  })
})

// A container recreated while asleep (a migration) and never started: status "created", no FinishedAt
describe('isDeepSleepDue: recreated, never started', () => {
  const created = (over: Partial<SandboxState> = {}) => state({ status: 'created', finishedAt: '0001-01-01T00:00:00Z', createdAt: '2026-10-03T12:00:00Z', ...over })
  it('counts from when the container was created', () => {
    expect(isDeepSleepDue(created(), NOW)).toBe(true)
    expect(isDeepSleepDue(created({ createdAt: '2026-10-03T12:00:01Z' }), NOW)).toBe(false)
  })
  it('never without a creation time, or with deep sleep off', () => {
    expect(isDeepSleepDue(created({ createdAt: undefined }), NOW)).toBe(false)
    expect(isDeepSleepDue(created({ deepSleepAfter: 'off' }), NOW)).toBe(false)
  })
})

describe('deep sleep log', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('says since when it has not run (the creation time for one never started), not Docker’s empty time', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.mocked(listManagedContainers).mockResolvedValue([meta('p9m-a')])
    vi.mocked(getSandboxState).mockResolvedValue(state({ status: 'created', finishedAt: '0001-01-01T00:00:00Z', createdAt: '2026-10-01T09:00:00Z' }))
    await runDeepSleepOnce(NOW)
    expect(log).toHaveBeenCalledWith('[deep-sleep] p9m-a asleep since 2026-10-01T09:00:00.000Z, down')
    log.mockRestore()
  })
})
