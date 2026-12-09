import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { sandboxMeta } from '../../helpers/sandboxMeta'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-run-'))
vi.stubEnv('SANDBOXES_DIR', root)
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// What happened, in order
const log = vi.hoisted(() => [] as string[])
vi.mock('../../../services/hold', async orig => {
  const real = await orig<typeof import('../../../services/hold')>()
  return {
    ...real,
    holdSandbox: vi.fn((...a: Parameters<typeof real.holdSandbox>) => { const hold = real.holdSandbox(...a); log.push('hold'); return hold }),
    releaseHold: vi.fn((...a: Parameters<typeof real.releaseHold>) => { const hold = real.releaseHold(...a); if (hold) log.push('release'); return hold }),
  }
})

import { uploadAhead, stoppedBackup, cancelBackup, recoverHolds, recoverBackups, type RunDeps } from '../../../services/backup/run'
import { backupState, newBackupState, updateBackupState, writeBackupState, type BackupEntry } from '../../../services/backup/state'
import { ResticError, type Restic, type Snapshot } from '../../../services/backup/restic'
import { changeHold, failHold, HeldError, holdOf, holdSandbox, releaseHold, resumeDone, resumingOf, wakeAfterHold } from '../../../services/hold'
import { removeOnce } from '../../../services/removing'
import { forgetSandboxDir } from '../../../services/sandboxPaths'

const NAME = 'p9m-shop'
const dir = path.join(root, 'a@b.c', NAME)
const DAILY = { cron: '0 3 * * *', timeZone: 'UTC' }
const MIN = 60_000
const DAY = 24 * 60 * MIN
const COMPOSE = `services:
  sandbox:
    image: ghcr.io/csakaszamok/foxglove:0.12.0-sysbox
    cpus: 2
    mem_limit: 4096m
    labels:
      p9m.owner: "a@b.c"
      p9m.deep_sleep_after: 7d
  socat:
    labels:
      traefik.http.middlewares.sablier-${NAME}.plugin.sablier.sessionDuration: 30m
`

/** The sandbox's container; null in deep sleep */
let box: { status: string; startedAt: string } | null
let starts: number
let made: number
/** What the repository holds besides the backups made in the test */
let snapshots: Snapshot[]
let id: string
const start = () => { box = { status: 'running', startedAt: `2026-12-09T02:00:${String(++starts).padStart(2, '0')}Z` } }
const asleep = () => { box = { status: 'exited', startedAt: '2026-12-01T00:00:00Z' } }
const snap = (n: number | string) => String(n).padStart(64, '0')
/** hours: how old it is */
const snapshot = (sid: string, tag: string, host = id, hours = 1): Snapshot => ({ id: sid, time: new Date(Date.now() - hours * 60 * MIN).toISOString(), host, tags: [tag, `name:${NAME}`] })
const entry = (n: number, over: Partial<BackupEntry> = {}): BackupEntry => ({ id: snap(n), at: new Date(Date.now() - n * 60 * MIN).toISOString(), stoppedMs: 1, ...over })

function fakeRestic() {
  const gone = new Set<string>()
  const backup = vi.fn<Restic['backup']>(async () => { log.push('backup'); return { id: snap(`a${++made}`), added: 1 } })
  return {
    ready: vi.fn<Restic['ready']>(async () => { log.push('ready') }),
    backup,
    snapshots: vi.fn<Restic['snapshots']>(async () => {
      const here = backup.mock.settledResults.flatMap((r, i) => r.type === 'fulfilled' ? [{ ...snapshot(r.value.id, '', id, -i / 60), tags: backup.mock.calls[i][0].tags }] : [])
      return [...snapshots, ...here].filter(x => !gone.has(x.id))
    }),
    restoreVolume: vi.fn<Restic['restoreVolume']>(),
    readConfig: vi.fn<Restic['readConfig']>(),
    forget: vi.fn<Restic['forget']>(async ids => { log.push('forget'); ids.forEach(x => gone.add(x)) }),
    keepLast: vi.fn<Restic['keepLast']>(async () => { log.push('keepLast') }),
    upkeep: vi.fn<Restic['upkeep']>(),
    cleanUp: vi.fn<Restic['cleanUp']>(async () => { log.push('cleanUp') }),
  }
}
function fakes() {
  const restic = fakeRestic()
  return {
    config: { repository: '/mnt/backups', password: 'the-password', minIntervalMs: DAY, keep: 7, keepDeletedMs: 30 * DAY, maxStopMs: 30 * MIN, env: {} },
    restic,
    sandbox: vi.fn<RunDeps['sandbox']>(async name => sandboxMeta({ name, owner: 'a@b.c', runtime: 'sysbox', template: 'starter', status: box?.status ?? 'deep_sleep' })),
    state: vi.fn<RunDeps['state']>(async () => box && { ...box }),
    volumes: vi.fn<RunDeps['volumes']>(async () => [`${NAME}_docker_data`, `${NAME}_sandbox_srv`]),
    stop: vi.fn<RunDeps['stop']>(async () => { log.push('stop'); if (box) box.status = 'exited' }),
    resume: vi.fn<RunDeps['resume']>(async () => { log.push('resume'); start() }),
  }
}
let d: ReturnType<typeof fakes>
/** restic's backup, until it is aborted */
const endless: Restic['backup'] = o => new Promise((_, reject) => o.signal!.addEventListener('abort', () => reject(o.signal!.reason)))
const never = () => new Promise<never>(() => {})
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('it did not fail') }, e => e as Error)
const reached = (fn: { mock: { calls: unknown[] } }) => vi.waitFor(() => expect(fn.mock.calls.length).toBeGreaterThan(0))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date('2026-12-09T03:00:00Z') })
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(path.join(root, 'a@b.c'), { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), COMPOSE)
  forgetSandboxDir()
  const state = newBackupState(DAILY)
  id = state.backupId
  writeBackupState(NAME, state)
  starts = made = 0
  snapshots = []
  start()
  d = fakes()
  log.length = 0
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('a stopped backup', () => {
  it('of a running sandbox: the storage first, and the sandbox is back before anything is tidied', async () => {
    const e = await stoppedBackup(NAME, {}, d)
    expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'release', 'resume', 'keepLast'])
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
    expect(e).toEqual({ id: snap('a1'), at: expect.any(String), stoppedMs: expect.any(Number) })
    expect(holdOf(NAME)).toBeNull()
    expect(backupState(NAME)).toMatchObject({ last: { result: 'ok' }, backups: [e] })
  })
  it('of one asleep or in deep sleep: it is not started', async () => {
    for (const set of [asleep, () => { box = null }]) {
      set()
      log.length = 0
      expect((await stoppedBackup(NAME, {}, d)).stoppedMs).toBeNull()
      expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'release', 'keepLast'])
    }
    expect(d.resume).not.toHaveBeenCalled()
  })
  it('of one asleep that was visited meanwhile: woken, within the limits', async () => {
    asleep()
    d.restic.backup.mockImplementation(async () => { wakeAfterHold(NAME); return { id: snap(1), added: 1 } })
    await stoppedBackup(NAME, {}, d)
    expect(d.resume.mock.calls).toEqual([[NAME, false]])
    // At its owner's limit: no failure
    asleep()
    d.resume.mockClear().mockRejectedValue(Object.assign(new Error('limit'), { code: 'LIMIT' }))
    await stoppedBackup(NAME, {}, d)
    expect(d.resume).toHaveBeenCalledTimes(1)
    expect(backupState(NAME)!.last).toEqual({ at: expect.any(String), result: 'ok' })
  })
  it('a start under way when it is held counts as running', async () => {
    asleep()
    d.stop.mockImplementation(async () => { start(); box!.status = 'exited'; log.push('stop') })
    d.restic.backup.mockImplementation(async () => { expect(holdOf(NAME)).toMatchObject({ wasRunning: true }); return { id: snap(1), added: 1 } })
    expect((await stoppedBackup(NAME, {}, d)).stoppedMs).not.toBeNull()
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
    expect(d.restic.backup).toHaveBeenCalledTimes(1)
  })
  it('its data, tags and manifest', async () => {
    d.restic.backup.mockImplementation(async o => {
      expect(o).toMatchObject({ sandbox: NAME, backupId: id, volumes: [`${NAME}_docker_data`, `${NAME}_sandbox_srv`], tags: ['p9m:backup', `name:${NAME}`, 'owner:a@b.c'] })
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'backup-manifest.json'), 'utf8'))).toEqual({
        format: 1, source: NAME, owner: 'a@b.c', runtime: 'sysbox', template: 'starter', image: 'ghcr.io/csakaszamok/foxglove:0.12.0-sysbox',
        limits: { cpus: 2, memory: 4 * 1024 ** 3 }, idle_timeout: '30m', deep_sleep_after: '7d', copied_at: expect.any(String), secrets_excluded: true,
        volumes: ['docker_data', 'sandbox_srv'], backupId: id, schedule: DAILY,
      })
      return { id: snap(1), added: 1 }
    })
    await stoppedBackup(NAME, {}, d)
  })
  it('how long it was down', async () => {
    d.restic.backup.mockImplementation(async () => { vi.setSystemTime(Date.now() + 60_000); return { id: snap(1), added: 1 } })
    d.resume.mockImplementation(async () => { vi.setSystemTime(Date.now() + 10_000); start() })
    expect((await stoppedBackup(NAME, {}, d)).stoppedMs).toBe(70_000)
    expect(backupState(NAME)!.backups[0].stoppedMs).toBe(70_000)
  })
  it('needs backups turned on once, and a sandbox that is not held', async () => {
    holdSandbox(NAME, 'restore', false)
    await expect(stoppedBackup(NAME, {}, d)).rejects.toMatchObject({ code: 'HELD' })
    expect(holdOf(NAME)?.reason).toBe('restore')
    releaseHold(NAME)
    fs.rmSync(path.join(dir, 'backup.json'))
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('never turned on')
    await expect(stoppedBackup(NAME, {})).rejects.toThrow('Backups are off')
    expect(d.restic.ready).not.toHaveBeenCalled()
  })
  it('one at a time per sandbox', async () => {
    const first = stoppedBackup(NAME, {}, d)
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('already')
    await expect(uploadAhead(NAME, d)).rejects.toThrow('already')
    await first
    await stoppedBackup(NAME, {}, d)
  })
})

describe('a safety backup', () => {
  it('is kept for seven days, and leaves the sandbox held and stopped for the restore', async () => {
    const e = await stoppedBackup(NAME, { safety: true, keepHeld: true }, d)
    expect(log).toEqual(['ready', 'hold', 'stop', 'backup'])
    expect(holdOf(NAME)).toMatchObject({ reason: 'backup', wasRunning: true })
    expect(d.restic.backup.mock.calls[0][0].tags[0]).toBe('p9m:safety')
    expect(e).toMatchObject({ stoppedMs: null, safetyUntil: new Date(Date.parse(e.at) + 7 * DAY).toISOString() })
    expect(backupState(NAME)!.backups).toEqual([e])
    changeHold(NAME, 'restore') // the job is over
  })
  it('that fails lets it go', async () => {
    d.restic.backup.mockRejectedValue(new Error('disk full'))
    await expect(stoppedBackup(NAME, { safety: true, keepHeld: true }, d)).rejects.toThrow('disk full')
    expect(holdOf(NAME)).toBeNull()
    expect(d.resume).toHaveBeenCalledTimes(1)
  })
})

describe('what goes wrong', () => {
  const failed = (message: unknown) => expect(backupState(NAME)!.last).toEqual({ at: expect.any(String), result: 'failed', message })

  it.each<[string, () => void]>([
    ['the storage does not answer', () => d.restic.ready.mockRejectedValue(new ResticError('unreachable', 'reason X'))],
    ['Docker does not list its volumes', () => d.volumes.mockRejectedValue(new Error('reason X'))],
    ['Docker does not say whether it runs', () => d.sandbox.mockRejectedValue(new Error('reason X'))],
    ['the disk is full', () => vi.mocked(holdSandbox).mockImplementationOnce(() => { throw new Error('reason X') })],
  ])('%s: it is not stopped', async (_, set) => {
    set()
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('reason X')
    expect(log.filter(l => l !== 'ready')).toEqual([])
    expect(d.stop).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
    failed('reason X')
  })
  it('without a volume it is not stopped either', async () => {
    d.volumes.mockResolvedValue([])
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('no volumes')
    expect(d.stop).not.toHaveBeenCalled()
  })
  it.each<[string, () => void]>([
    ['the stop', () => d.stop.mockRejectedValue(new Error('reason X'))],
    ['its state after the stop', () => { d.state.mockResolvedValueOnce({ ...box! }).mockRejectedValueOnce(new Error('reason X')) }],
    ['the backup', () => d.restic.backup.mockRejectedValue(new ResticError('unreachable', 'reason X'))],
    ['its state after the backup', () => { d.state.mockResolvedValueOnce({ ...box! }).mockResolvedValueOnce({ ...box!, status: 'exited' }).mockRejectedValueOnce(new Error('reason X')) }],
    ['noting the backup', () => d.restic.backup.mockImplementation(async () => { updateBackupState(NAME, s => ({ ...s, backupId: 'another' })); return { id: snap(1), added: 1 } })],
  ])('%s fails: it comes back', async (_, set) => {
    set()
    await caught(stoppedBackup(NAME, {}, d))
    expect(log.filter(l => l !== 'forget').slice(-2)).toEqual(['release', 'resume'])
    expect(holdOf(NAME)).toBeNull()
    expect(box!.status).toBe('running')
    expect(backupState(NAME)!.backups).toEqual([])
    if (_ !== 'noting the backup') failed('reason X')
  })
  it('one asleep whose backup fails stays asleep', async () => {
    asleep()
    d.restic.backup.mockRejectedValue(new Error('reason X'))
    await caught(stoppedBackup(NAME, {}, d))
    expect(d.resume).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
  })
  it('it does not start again: tried three times, then shown', async () => {
    d.resume.mockRejectedValue(new Error('no such image'))
    const done = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(MIN)
    const e = await done
    expect(d.resume).toHaveBeenCalledTimes(3)
    expect(e.stoppedMs).toBeNull()
    expect(backupState(NAME)).toMatchObject({ last: { result: 'ok', message: expect.stringContaining('did not start again: no such image') }, backups: [e] })
    d.restic.backup.mockRejectedValue(new Error('reason X'))
    const second = caught(stoppedBackup(NAME, {}, d))
    start()
    await vi.advanceTimersByTimeAsync(MIN)
    expect((await second).message).toBe('reason X')
    failed(expect.stringMatching(/^reason X.*did not start again: no such image/))
  })
  it('one that starts at the second try is fine', async () => {
    d.resume.mockRejectedValueOnce(new Error('busy'))
    const done = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(MIN)
    expect((await done).stoppedMs).toBeGreaterThan(0)
    expect(backupState(NAME)!.last).toEqual({ at: expect.any(String), result: 'ok' })
  })
  it('a start that hangs does not keep the job for ever', async () => {
    d.resume.mockImplementation(never)
    const done = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(20 * MIN)
    await done
    expect(backupState(NAME)!.last!.message).toContain('did not start again')
  })
})

describe('until it was started again', () => {
  it('it is noted in its directory, for a Purgatorium that is stopped meanwhile', async () => {
    d.resume.mockImplementation(async () => {
      expect(holdOf(NAME)).toBeNull()
      expect(resumingOf(NAME)).not.toBeNull()
    })
    await stoppedBackup(NAME, {}, d)
    expect(d.resume).toHaveBeenCalledTimes(1)
    expect(resumingOf(NAME)).toBeNull()
  })
  it('or that was given up', async () => {
    d.resume.mockImplementation(async () => { expect(resumingOf(NAME)).not.toBeNull(); throw new Error('no such image') })
    const job = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(MIN)
    await job
    expect(d.resume).toHaveBeenCalledTimes(3)
    expect(resumingOf(NAME)).toBeNull()
  })
  it('one stopped on purpose meanwhile stays so', async () => {
    d.resume.mockImplementation(async () => { resumeDone(NAME); throw new Error('no') })
    const job = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(MIN)
    await job
    expect(d.resume).toHaveBeenCalledTimes(1)
  })
  it('on a full disk it comes back all the same', async () => {
    d.restic.backup.mockImplementation(async () => { vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC') }); throw new Error('no') })
    await caught(stoppedBackup(NAME, {}, d))
    expect(holdOf(NAME)).toBeNull()
    expect(d.resume).toHaveBeenCalledTimes(1)
  })
  it('a backup meanwhile starts it, also if it does not run yet', async () => {
    holdSandbox(NAME, 'backup', true)
    releaseHold(NAME, true)
    asleep()
    await stoppedBackup(NAME, {}, d)
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
  })
})

describe('BACKUP_MAX_STOP', () => {
  const gaveUp = async (job: Promise<unknown>) => {
    const err = caught(job)
    await vi.advanceTimersByTimeAsync(30 * MIN - 1000)
    expect(d.resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect((await err).message).toContain('30m')
    expect(d.resume).toHaveBeenCalledTimes(1)
    expect(holdOf(NAME)).toBeNull()
    expect(backupState(NAME)!.last).toMatchObject({ result: 'failed', message: expect.stringContaining('30m') })
  }
  it('a backup that takes longer is aborted, and the sandbox comes back', async () => {
    d.restic.backup.mockImplementation(endless)
    await gaveUp(stoppedBackup(NAME, {}, d))
  })
  it.each<[string, () => void]>([
    ['a stop', () => d.stop.mockImplementation(never)],
    ['a backup that cannot be aborted', () => d.restic.backup.mockImplementation(never)],
    ['Docker, asked for its state', () => { d.state.mockResolvedValueOnce({ ...box! }).mockImplementation(never) }],
  ])('%s that hangs does not keep it down', async (_, set) => {
    set()
    await gaveUp(stoppedBackup(NAME, {}, d))
  })
  it('a backup that ends after it was given up on is forgotten', async () => {
    let end!: (r: { id: string; added: number }) => void
    d.restic.backup.mockImplementation(() => new Promise(r => { end = r }))
    await gaveUp(stoppedBackup(NAME, {}, d))
    end({ id: snap('1a7e'), added: 1 })
    await vi.waitFor(() => expect(d.restic.forget).toHaveBeenCalledWith([snap('1a7e')]))
    expect(backupState(NAME)!.backups).toEqual([])
  })
  // A stop cannot be aborted: Docker may still stop the sandbox after it was started again
  describe('a stop that ends after it was given up on', () => {
    let end!: () => void
    beforeEach(() => { d.stop.mockImplementation(() => new Promise(r => { end = () => { box!.status = 'exited'; r() } })) })
    it('the sandbox is started once more', async () => {
      await gaveUp(stoppedBackup(NAME, {}, d))
      expect(resumingOf(NAME)).not.toBeNull()
      end()
      await vi.waitFor(() => expect(d.resume).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(resumingOf(NAME)).toBeNull())
      expect(box!.status).toBe('running')
    })
    it('not if it was stopped on purpose since', async () => {
      await gaveUp(stoppedBackup(NAME, {}, d))
      resumeDone(NAME)
      end()
      await vi.advanceTimersByTimeAsync(MIN)
      expect(d.resume).toHaveBeenCalledTimes(1)
    })
    it('not if it is being backed up again: that starts it', async () => {
      await gaveUp(stoppedBackup(NAME, {}, d))
      const endFirst = end
      const { since } = resumingOf(NAME)!
      d.stop.mockImplementation(async () => { if (box) box.status = 'exited' })
      d.restic.backup.mockImplementationOnce(async () => {
        endFirst()
        await vi.advanceTimersByTimeAsync(MIN)
        expect(d.resume).toHaveBeenCalledTimes(1)
        return { id: snap(1), added: 1 }
      })
      await stoppedBackup(NAME, {}, d)
      expect(d.resume).toHaveBeenCalledTimes(2)
      expect(d.stop.mock.calls[0]).toEqual([NAME, since])
      expect(d.stop.mock.calls[1][1]).not.toBe(since)
    })
    it('one that was asleep is left alone', async () => {
      asleep()
      const job = caught(stoppedBackup(NAME, {}, d))
      await vi.advanceTimersByTimeAsync(32 * MIN)
      await job
      end()
      await vi.advanceTimersByTimeAsync(MIN)
      expect(d.resume).not.toHaveBeenCalled()
    })
  })
  it.each<[string, () => Promise<void>]>([['given up on', never], ['that failed', async () => { throw new Error('no') }]])('a start under way and a stop %s: it counts as running', async (_, stop) => {
    asleep()
    d.stop.mockImplementation(() => { start(); return stop() })
    const job = caught(stoppedBackup(NAME, {}, d))
    await vi.advanceTimersByTimeAsync(32 * MIN)
    await job
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
  })
  it('one that was just done is kept', async () => {
    d.restic.backup.mockImplementation(o => new Promise(r => o.signal!.addEventListener('abort', () => r({ id: snap(1), added: 1 }))))
    const done = stoppedBackup(NAME, {}, d)
    await vi.advanceTimersByTimeAsync(30 * MIN)
    expect((await done).id).toBe(snap(1))
  })
  // A timer longer than 24.8 days fires at once
  it('of 60 days is not a moment', async () => {
    d.config.maxStopMs = 60 * DAY
    let signal!: AbortSignal
    d.restic.backup.mockImplementation(async o => { signal = o.signal!; return { id: snap(1), added: 1 } })
    d.stop.mockImplementation(async () => { box!.status = 'exited'; await vi.advanceTimersByTimeAsync(MIN) })
    await stoppedBackup(NAME, {}, d)
    expect(signal.aborted).toBe(false)
  })
})

describe('a sandbox that is started anyway', () => {
  const startedDuring = (times: number) => d.restic.backup.mockImplementation(async () => {
    log.push('backup')
    if (++made <= times) start()
    return { id: snap(`a${made}`), added: 1 }
  })
  it('its backup is forgotten, and made once more', async () => {
    startedDuring(1)
    const e = await stoppedBackup(NAME, {}, d)
    expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'stop', 'backup', 'release', 'resume', 'forget', 'keepLast'])
    expect(e.id).toBe(snap('a2'))
    expect(d.restic.forget).toHaveBeenCalledWith([snap('a1')])
  })
  it('started and stopped again counts too', async () => {
    d.restic.backup.mockImplementationOnce(async () => { start(); box!.status = 'exited'; return { id: snap(1), added: 1 } })
    expect((await stoppedBackup(NAME, {}, d)).id).toBe(snap('a1'))
    expect(d.restic.backup).toHaveBeenCalledTimes(2)
  })
  it('a second time it failed', async () => {
    startedDuring(2)
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('started')
    expect(d.restic.backup).toHaveBeenCalledTimes(2)
    expect(d.restic.forget).toHaveBeenCalledWith([snap('a1'), snap('a2')])
    expect(backupState(NAME)).toMatchObject({ last: { result: 'failed' }, backups: [] })
    expect(log.slice(-3)).toEqual(['release', 'resume', 'forget'])
  })
  it('running again right after the stop: nothing is saved of it', async () => {
    d.stop.mockImplementation(async () => { start() })
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('started')
    expect(d.stop).toHaveBeenCalledTimes(2)
    expect(d.restic.backup).not.toHaveBeenCalled()
  })
  it('one that was asleep runs afterwards', async () => {
    asleep()
    startedDuring(1)
    await stoppedBackup(NAME, {}, d)
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
  })
})

describe('what is kept', () => {
  const forgotten = () => d.restic.forget.mock.calls.flat(2).sort()
  const listed = () => backupState(NAME)!.backups.map(b => b.id)
  const list = (...backups: BackupEntry[]) => updateBackupState(NAME, s => ({ ...s, backups }))
  const until = (ms: number) => ({ safetyUntil: new Date(Date.now() + ms).toISOString() })
  /** The first attempt is void: the backup of the second is kept */
  const voidOnce = () => d.restic.backup.mockImplementationOnce(async () => { start(); return { id: snap('bad'), added: 1 } })

  it('the uploads ahead go, after the sandbox is back; never those of another id', async () => {
    snapshots = [snapshot(snap(1), 'p9m:ahead'), snapshot(snap(2), 'other'), snapshot(snap(3), 'p9m:backup', 'another'), snapshot(snap(4), 'p9m:ahead', 'another')]
    await stoppedBackup(NAME, {}, d)
    expect(d.restic.snapshots).toHaveBeenCalledWith({ backupId: id })
    expect(forgotten()).toEqual([snap(1)])
    expect(d.restic.keepLast).toHaveBeenCalledWith(id, 7)
    expect(log.slice(-4)).toEqual(['release', 'resume', 'forget', 'keepLast'])
  })
  // After a lost server or a disk rolled back, backup.json is older than the repository
  it('backups that backup.json does not list stay: only keepLast, by age, forgets a backup', async () => {
    d.config.keep = 3
    list(entry(5), entry(6))
    snapshots = [2, 3, 5, 6].map(n => snapshot(snap(n), 'p9m:backup', id, n)).concat(snapshot(snap(4), 'p9m:safety', id, 4))
    await stoppedBackup(NAME, {}, d)
    expect(forgotten()).toEqual([])
    expect(d.restic.keepLast.mock.calls).toEqual([[id, 3]])
    // That keeps a1, 2 and 3, so the two listed are gone
    expect(listed()).toEqual([snap('a1')])
  })
  it('the list shows what is really kept: the newest BACKUP_KEEP, and the safety ones until their day', async () => {
    d.config.keep = 2
    list(entry(1, until(DAY)), entry(2), entry(3), entry(4, until(-DAY)), entry(5, until(DAY)))
    // In no order; 5 is not there any more
    snapshots = [snapshot(snap(3), 'p9m:backup', id, 3), snapshot(snap(4), 'p9m:safety', id, 4), snapshot(snap(2), 'p9m:backup', id, 2), snapshot(snap(1), 'p9m:safety', id, 1)]
    await stoppedBackup(NAME, {}, d)
    expect(listed()).toEqual([snap('a1'), snap(1), snap(2)])
    expect(forgotten()).toEqual([snap(4)])
    expect(d.restic.keepLast).toHaveBeenCalledWith(id, 2)
  })
  it('a backup missing from the repository is not shown', async () => {
    list(entry(1))
    await stoppedBackup(NAME, {}, d)
    expect(listed()).toEqual([snap('a1')])
  })
  it('the list is written before anything is forgotten', async () => {
    d.config.keep = 1
    list(entry(1), entry(2, until(-DAY)))
    snapshots = [snapshot(snap(1), 'p9m:backup'), snapshot(snap(2), 'p9m:safety')]
    d.restic.forget.mockImplementation(async () => expect(listed()).toEqual([snap('a1')]))
    await stoppedBackup(NAME, {}, d)
    expect(d.restic.keepLast).toHaveBeenCalled()
  })
  it('a list of backups that cannot be had changes nothing', async () => {
    d.config.keep = 1
    list(entry(1), entry(2, until(-DAY)))
    voidOnce()
    d.restic.snapshots.mockRejectedValue(new ResticError('locked', 'in use'))
    await stoppedBackup(NAME, {}, d)
    expect(listed()).toEqual([snap('a1'), snap(1), snap(2)])
    expect(backupState(NAME)!.unwanted).toEqual([snap('bad')])
    expect(d.restic.forget).not.toHaveBeenCalled()
    expect(d.restic.keepLast).not.toHaveBeenCalled()
  })
  it.each(['snapshots', 'forget', 'keepLast'] as const)('%s fails: next time, the backup is fine', async what => {
    snapshots = [snapshot(snap(3), 'p9m:ahead')]
    d.restic[what].mockRejectedValue(new ResticError('locked', 'in use'))
    const e = await stoppedBackup(NAME, {}, d)
    expect(backupState(NAME)).toMatchObject({ last: { result: 'ok' }, backups: [e] })
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('in use'))
    if (what !== 'keepLast') expect(d.restic.keepLast).not.toHaveBeenCalled()
  })
  it('a new sandbox of that name is left alone', async () => {
    const other = { ...newBackupState(DAILY), backups: [entry(1), entry(2)] }
    d.config.keep = 1
    d.restic.snapshots.mockImplementation(async () => {
      fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify(other))
      return [snapshot(snap('a1'), 'p9m:backup')]
    })
    await stoppedBackup(NAME, {}, d)
    expect(backupState(NAME)).toEqual(other)
    expect(forgotten()).toEqual([])
  })

  describe('one that is no backup', () => {
    it('is forgotten, and does not count among those kept', async () => {
      d.config.keep = 2
      list(entry(1))
      snapshots = [snapshot(snap(1), 'p9m:backup')]
      voidOnce()
      await stoppedBackup(NAME, {}, d)
      expect(listed()).toEqual([snap('a1'), snap(1)])
      expect(forgotten()).toEqual([snap('bad')])
      expect(log.slice(-2)).toEqual(['forget', 'keepLast'])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
    it('and cannot be forgotten now: remembered, and not counted by keepLast meanwhile', async () => {
      voidOnce()
      d.restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
      await stoppedBackup(NAME, {}, d)
      expect(backupState(NAME)!.unwanted).toEqual([snap('bad')])
      expect(d.restic.keepLast).not.toHaveBeenCalled()
      await stoppedBackup(NAME, {}, d)
      expect(d.restic.forget).toHaveBeenLastCalledWith([snap('bad')])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
    it('is tried again also after a backup that failed, which forgets nothing else', async () => {
      list(entry(1), entry(2, until(-DAY)))
      updateBackupState(NAME, s => ({ ...s, unwanted: [snap('bad')] }))
      snapshots = [snapshot(snap('bad'), 'p9m:backup'), snapshot(snap(1), 'p9m:backup'), snapshot(snap(2), 'p9m:safety'), snapshot(snap(3), 'p9m:ahead')]
      d.restic.backup.mockRejectedValue(new Error('reason X'))
      await caught(stoppedBackup(NAME, {}, d))
      expect(forgotten()).toEqual([snap('bad')])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
      expect(listed()).toEqual([snap(1), snap(2)])
      expect(d.restic.keepLast).not.toHaveBeenCalled()
    })
    it('after a failed backup without any, the storage is not asked', async () => {
      d.restic.backup.mockRejectedValue(new Error('reason X'))
      await caught(stoppedBackup(NAME, {}, d))
      expect(d.restic.snapshots).not.toHaveBeenCalled()
    })
    it('and is gone already: no longer remembered', async () => {
      updateBackupState(NAME, s => ({ ...s, unwanted: [snap('bad')] }))
      await stoppedBackup(NAME, {}, d)
      expect(forgotten()).toEqual([])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
      expect(d.restic.keepLast).toHaveBeenCalled()
    })
    it('from a safety backup is remembered, since that tidies nothing', async () => {
      voidOnce()
      await stoppedBackup(NAME, { safety: true, keepHeld: true }, d)
      expect(d.restic.forget).not.toHaveBeenCalled()
      expect(backupState(NAME)!.unwanted).toEqual([snap('bad')])
    })
    it('a safety one past its day that cannot be forgotten now is remembered too', async () => {
      list(entry(2, until(-DAY)))
      snapshots = [snapshot(snap(2), 'p9m:safety')]
      d.restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
      await stoppedBackup(NAME, {}, d)
      expect(backupState(NAME)).toMatchObject({ unwanted: [snap(2)], backups: [{ id: snap('a1') }] })
      await stoppedBackup(NAME, {}, d)
      expect(d.restic.forget).toHaveBeenLastCalledWith([snap(2)])
    })
    it('one that ends late and cannot be forgotten then is remembered', async () => {
      let end!: (r: { id: string; added: number }) => void
      d.restic.backup.mockImplementation(() => new Promise(r => { end = r }))
      const job = caught(stoppedBackup(NAME, {}, d))
      await vi.advanceTimersByTimeAsync(32 * MIN)
      await job
      d.restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
      end({ id: snap('1a7e'), added: 1 })
      await vi.waitFor(() => expect(d.restic.forget).toHaveBeenCalledWith([snap('1a7e')]))
      expect(backupState(NAME)!.unwanted).toEqual([snap('1a7e')])
    })
  })
})

describe('uploading ahead', () => {
  it('stops nothing, and notes when it was done', async () => {
    d.restic.backup.mockImplementation(async o => { expect(o.tags).toEqual(['p9m:ahead', `name:${NAME}`, 'owner:a@b.c']); vi.setSystemTime('2026-12-09T04:00:00Z'); return { id: snap(1), added: 1 } })
    await uploadAhead(NAME, d)
    expect(log).toEqual(['ready'])
    expect(d.stop).not.toHaveBeenCalled()
    expect(backupState(NAME)).toMatchObject({ aheadAt: '2026-12-09T04:00:00.000Z', backups: [] })
    expect(fs.existsSync(path.join(dir, 'backup-manifest.json'))).toBe(true)
  })
  it('that fails is not noted', async () => {
    d.restic.backup.mockRejectedValue(new Error('no'))
    await expect(uploadAhead(NAME, d)).rejects.toThrow('no')
    expect(backupState(NAME)!.aheadAt).toBeUndefined()
  })
  it('of a held sandbox is refused', async () => {
    holdSandbox(NAME, 'restore', false)
    await expect(uploadAhead(NAME, d)).rejects.toMatchObject({ code: 'HELD' })
  })
  it('gives way to a stopped backup', async () => {
    d.restic.backup.mockImplementationOnce(endless)
    const ahead = caught(uploadAhead(NAME, d))
    await reached(d.restic.backup)
    await stoppedBackup(NAME, {}, d)
    expect((await ahead).message).toContain('backed up')
  })
})

describe('a sandbox that is deleted', () => {
  const deleted = (job: () => Promise<unknown> = async () => {}) => removeOnce(NAME, async () => { await cancelBackup(NAME); await job(); return '' })

  it('its backup is aborted and lets it go, and it is not started', async () => {
    d.restic.backup.mockImplementation(endless)
    const job = caught(stoppedBackup(NAME, {}, d))
    await reached(d.restic.backup)
    await deleted(async () => expect(holdOf(NAME)).toBeNull())
    expect((await job).message).toContain('deleted')
    expect(d.resume).not.toHaveBeenCalled()
  })
  it('a storage that does not answer does not keep it waiting', async () => {
    d.restic.ready.mockImplementation(never)
    const job = caught(stoppedBackup(NAME, {}, d))
    await reached(d.restic.ready)
    const gone = deleted()
    await vi.advanceTimersByTimeAsync(1000)
    await gone
    expect((await job).message).toContain('deleted')
    expect(d.stop).not.toHaveBeenCalled()
  })
  // A restore would go on with a sandbox whose volumes are being archived
  it.each<[string, () => unknown]>([
    ['aborted', () => deleted()],
    ['not told yet', () => removeOnce(NAME, () => new Promise(r => setTimeout(() => r(''), MIN)))],
  ])('just as the backup before a restore is done (%s): that fails, and it is let go', async (_, remove) => {
    let gone: unknown
    d.restic.backup.mockImplementation(async () => { gone = remove(); return { id: snap(1), added: 1 } })
    const err = await caught(stoppedBackup(NAME, { safety: true, keepHeld: true }, d))
    expect(err.message).toContain('deleted')
    expect(holdOf(NAME)).toBeNull()
    expect(resumingOf(NAME)).toBeNull()
    expect(d.resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(MIN)
    await gone
  })
  it('its upload ahead is aborted', async () => {
    d.restic.backup.mockImplementation(endless)
    const job = caught(uploadAhead(NAME, d))
    await reached(d.restic.backup)
    await deleted()
    expect((await job).message).toContain('deleted')
  })
  it('does not wait until old backups are forgotten', async () => {
    let answer!: (s: Snapshot[]) => void
    d.restic.snapshots.mockImplementation(() => new Promise(r => { answer = r }))
    const job = stoppedBackup(NAME, {}, d)
    await reached(d.restic.snapshots)
    await deleted()
    // but a new backup does: what it has just made would be forgotten with the unknown ones
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('already')
    answer([])
    await job
  })
  it('no backup begins on it', async () => {
    let end!: () => void
    const gone = removeOnce(NAME, () => new Promise(r => { end = () => r('') }))
    await expect(stoppedBackup(NAME, {}, d)).rejects.toThrow('being deleted')
    await expect(uploadAhead(NAME, d)).rejects.toThrow('being deleted')
    end()
    await gone
  })
  it('without a backup there is nothing to cancel', () => cancelBackup(NAME))
})

describe("Purgatorium's start, after it stopped during a backup", () => {
  const BOXES = ['p9m-ran', 'p9m-visited', 'p9m-slept', 'p9m-restored', 'p9m-failed']
  const hold = (name: string, reason: 'backup' | 'restore', ran = false) => {
    const box = path.join(root, 'a@b.c', name)
    fs.mkdirSync(box, { recursive: true })
    fs.writeFileSync(path.join(box, 'docker-compose.yml'), COMPOSE)
    forgetSandboxDir()
    holdSandbox(name, reason, ran)
  }
  const migrate = vi.fn(async () => { log.push('migrate') })
  const at = () => ({ config: null, restic: d.restic, resume: vi.fn<RunDeps['resume']>(async name => { log.push(`resume ${name}`) }) })
  beforeEach(() => { migrate.mockClear() })

  it('holds for a backup are dropped; those that ran or were visited start again; a restore stays held, as failed', async () => {
    for (const name of BOXES) hold(name, name === 'p9m-restored' || name === 'p9m-failed' ? 'restore' : 'backup', name !== 'p9m-slept' && name !== 'p9m-visited')
    wakeAfterHold('p9m-visited')
    failHold('p9m-failed', 'a volume is missing')
    expect((await recoverHolds()).sort()).toEqual(['p9m-ran', 'p9m-visited'])
    expect(BOXES.slice(0, 3).map(holdOf)).toEqual([null, null, null])
    expect(holdOf('p9m-restored')).toMatchObject({ reason: 'restore', wasRunning: true, failed: expect.stringContaining('stopped') })
    expect(holdOf('p9m-failed')!.failed).toBe('a volume is missing')
  })
  it('its last backup failed, unless it was done by then', async () => {
    holdSandbox(NAME, 'backup', true)
    await recoverHolds()
    expect(backupState(NAME)!.last).toMatchObject({ result: 'failed', message: expect.stringContaining('Purgatorium') })
    holdSandbox(NAME, 'backup', true)
    vi.setSystemTime(Date.now() + 1000)
    updateBackupState(NAME, s => ({ ...s, last: { at: new Date().toISOString(), result: 'ok' } }))
    await recoverHolds()
    expect(backupState(NAME)!.last!.result).toBe('ok')
  })
  it('one that cannot be let go does not keep the others down', async () => {
    hold('p9m-ran', 'backup', true)
    hold('p9m-visited', 'backup', true)
    vi.mocked(releaseHold).mockImplementationOnce(() => { throw new Error('read-only file system') })
    expect(await recoverHolds()).toHaveLength(1)
  })
  it('in order: leftover containers, holds, migrations, starts; also with backups turned off since', async () => {
    hold('p9m-ran', 'backup', true)
    log.length = 0
    const deps = at()
    await recoverBackups(migrate, deps)
    expect(log).toEqual(['cleanUp', 'release', 'migrate', 'resume p9m-ran'])
    expect(deps.resume).toHaveBeenCalledWith('p9m-ran', true)
  })
  it('without a hold and without backups: the migrations, at once, and nothing else', async () => {
    const done = recoverBackups(migrate, at())
    expect(log).toEqual(['migrate'])
    await done
    expect(d.restic.cleanUp).not.toHaveBeenCalled()
  })
  it('with backups on, leftover containers are removed also without a hold', async () => {
    await recoverBackups(migrate, { ...at(), config: d.config })
    expect(log).toEqual(['cleanUp', 'migrate'])
  })
  it('a leftover that keeps running keeps nothing down; only it is tried again, until it is gone', async () => {
    hold('p9m-ran', 'backup', true)
    log.length = 0
    d.restic.cleanUp.mockRejectedValueOnce(new ResticError('other', 'could not be stopped')).mockRejectedValueOnce(new Error('again'))
    await recoverBackups(migrate, at())
    expect(log).toEqual(['release', 'migrate', 'resume p9m-ran'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not be stopped'))
    // A backup since then is not a leftover
    holdSandbox(NAME, 'backup', true)
    log.length = 0
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(log).toEqual(['cleanUp'])
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(log).toEqual(['cleanUp'])
    expect(holdOf(NAME)).not.toBeNull()
  })
  it('also without a hold', async () => {
    d.restic.cleanUp.mockRejectedValueOnce(new Error('no'))
    await recoverBackups(migrate, { ...at(), config: d.config })
    await vi.advanceTimersByTimeAsync(MIN)
    expect(log).toEqual(['migrate', 'cleanUp'])
  })
  it('a Docker that does not answer keeps nothing down', async () => {
    hold('p9m-ran', 'backup', true)
    log.length = 0
    d.restic.cleanUp.mockImplementation(never)
    const done = recoverBackups(migrate, at())
    await vi.advanceTimersByTimeAsync(MIN + 1)
    await done
    expect(log).toEqual(['release', 'migrate', 'resume p9m-ran'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1m'))
  })
  it('stopped again before it was started: the next one starts it, also if it was let go before', async () => {
    hold('p9m-ran', 'backup', true)
    hold('p9m-visited', 'backup')
    wakeAfterHold('p9m-visited')
    migrate.mockImplementationOnce(never)
    void recoverBackups(migrate, at())
    await reached(migrate)
    expect(['p9m-ran', 'p9m-visited'].map(holdOf)).toEqual([null, null])
    const deps = at()
    await recoverBackups(migrate, deps)
    expect(deps.resume.mock.calls.map(c => c[0]).sort()).toEqual(['p9m-ran', 'p9m-visited'])
    // and not once more
    const next = at()
    await recoverBackups(migrate, next)
    expect(next.resume).not.toHaveBeenCalled()
  })
  it('one stopped on purpose during the migrations is not started', async () => {
    hold('p9m-ran', 'backup', true)
    const deps = at()
    migrate.mockImplementationOnce(async () => { resumeDone('p9m-ran') })
    await recoverBackups(migrate, deps)
    expect(deps.resume).not.toHaveBeenCalled()
  })
  it('one that could not be noted on a full disk is started', async () => {
    hold('p9m-ran', 'backup', true)
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC') })
    const deps = at()
    await recoverBackups(migrate, deps)
    expect(deps.resume).toHaveBeenCalledTimes(1)
  })
  it('a start that fails is tried again, and does not keep the others down', async () => {
    hold('p9m-ran', 'backup', true)
    hold(NAME, 'backup', true)
    const deps = at()
    deps.resume.mockImplementation(async name => { if (name === NAME) throw new Error('no such image') })
    const done = recoverBackups(migrate, deps)
    await vi.advanceTimersByTimeAsync(MIN)
    await done
    expect(deps.resume.mock.calls.map(c => c[0]).sort()).toEqual(['p9m-ran', NAME, NAME, NAME].sort())
    expect(backupState(NAME)!.last!.message).toBe('Purgatorium was stopped during the backup. The sandbox did not start again: no such image')
  })
  it('one held again by then is started after that', async () => {
    hold('p9m-ran', 'backup', true)
    hold(NAME, 'backup', true)
    const deps = at()
    migrate.mockImplementationOnce(async () => { holdSandbox('p9m-ran', 'backup', false) })
    deps.resume.mockImplementation(async name => { holdSandbox(name, 'backup', false); throw new HeldError(name, holdOf(name)!) })
    await recoverBackups(migrate, deps)
    expect(deps.resume.mock.calls).toEqual([[NAME, true]])
    for (const name of ['p9m-ran', NAME]) expect(holdOf(name)!.wasRunning).toBe(true)
  })
})
