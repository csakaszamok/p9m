import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { sandboxMeta } from '../../helpers/sandboxMeta'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-run-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('P9M_PACKAGE_JSON', path.resolve('package.json'))
const VERSION = (JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }).version
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// What happened, in order
const log = vi.hoisted(() => [] as string[])
vi.mock('../../../services/holdWrite', async orig => {
  const real = await orig<typeof import('../../../services/holdWrite')>()
  return {
    ...real,
    holdSandbox: vi.fn((...a: Parameters<typeof real.holdSandbox>) => { const hold = real.holdSandbox(...a); log.push('hold'); return hold }),
    releaseHold: vi.fn((...a: Parameters<typeof real.releaseHold>) => { const hold = real.releaseHold(...a); if (hold) log.push('release'); return hold }),
  }
})

import { uploadAhead, stoppedBackup, cancelBackup, recoverHolds, recoverBackups, BusyError, QuietTimeoutError, TooLateError, isBusy, type RunDeps } from '../../../services/backup/run'
import { backupState, newBackupState } from '../../../services/backup/state'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import { ResticError, type Restic } from '../../../services/backup/restic'
import { HeldError, holdOf, resumingOf } from '../../../services/hold'
import { changeHold, failHold, holdSandbox, releaseHold, resumeDone, wakeAfterHold } from '../../../services/holdWrite'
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
let id: string
const start = () => { box = { status: 'running', startedAt: `2026-12-09T02:00:${String(++starts).padStart(2, '0')}Z` } }
const asleep = () => { box = { status: 'exited', startedAt: '2026-12-01T00:00:00Z' } }
const snap = (n: number | string) => String(n).padStart(64, '0')

function fakeRestic() {
  return {
    ready: vi.fn<Restic['ready']>(async () => { log.push('ready') }),
    backup: vi.fn<Restic['backup']>(async () => { log.push('backup'); return { id: snap(`a${++made}`), added: 1 } }),
    snapshots: vi.fn<Restic['snapshots']>(),
    restoreVolume: vi.fn<Restic['restoreVolume']>(),
    volumesIn: vi.fn<Restic['volumesIn']>(),
    readConfig: vi.fn<Restic['readConfig']>(),
    forget: vi.fn<Restic['forget']>(),
    keepLast: vi.fn<Restic['keepLast']>(),
    upkeep: vi.fn<Restic['upkeep']>(),
    size: vi.fn<Restic['size']>(async () => 0),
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
  start()
  d = fakes()
  log.length = 0
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('a stopped backup', () => {
  it('of a running sandbox: the storage first, and then it is back; old backups are not its business', async () => {
    const e = await stoppedBackup(NAME, {}, d)
    expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'release', 'resume'])
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
    expect(e).toEqual({ id: snap('a1'), at: expect.any(String), stoppedMs: expect.any(Number) })
    expect(holdOf(NAME)).toBeNull()
    expect(backupState(NAME)).toMatchObject({ last: { result: 'ok' }, backups: [e] })
    for (const f of ['snapshots', 'forget', 'keepLast'] as const) expect(d.restic[f]).not.toHaveBeenCalled()
  })
  it('of one asleep or in deep sleep: it is not started', async () => {
    for (const set of [asleep, () => { box = null }]) {
      set()
      log.length = 0
      expect((await stoppedBackup(NAME, {}, d)).stoppedMs).toBeNull()
      expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'release'])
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
    // Locked since the visit: it stays asleep, and the backup is as good
    asleep()
    d.resume.mockClear().mockRejectedValue(Object.assign(new Error('locked'), { code: 'LOCKED' }))
    await stoppedBackup(NAME, {}, d)
    asleep()
    expect(d.resume).toHaveBeenCalledTimes(1)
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
        limits: { cpus: 2, memory: 4 * 1024 ** 3 }, disk: null, idle_timeout: '30m', deep_sleep_after: '7d', copied_at: expect.any(String), secrets_excluded: true,
        volumes: ['docker_data', 'sandbox_srv'], backupId: id, schedule: DAILY, p9m_version: VERSION,
      })
      return { id: snap(1), added: 1 }
    })
    await stoppedBackup(NAME, {}, d)
  })
  it('its title is in the manifest when it has one', async () => {
    fs.writeFileSync(path.join(dir, 'title.json'), '{"title":"Shop"}')
    await stoppedBackup(NAME, {}, d)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'backup-manifest.json'), 'utf8')).title).toBe('Shop')
  })
  it('how long it was down', async () => {
    d.restic.backup.mockImplementation(async () => { vi.setSystemTime(Date.now() + 60_000); return { id: snap(1), added: 1 } })
    d.resume.mockImplementation(async () => { vi.setSystemTime(Date.now() + 10_000); start() })
    expect((await stoppedBackup(NAME, {}, d)).stoppedMs).toBe(70_000)
    expect(backupState(NAME)!.backups[0].stoppedMs).toBe(70_000)
  })
  it('from then on it was not seen running', async () => {
    for (const [opts, ran] of [[{ safety: true }, true], [{}, undefined]] as const) {
      updateBackupState(NAME, s => ({ ...s, ranSinceBackup: true }))
      await stoppedBackup(NAME, opts, d)
      expect(backupState(NAME)!.ranSinceBackup).toBe(ran)
    }
    updateBackupState(NAME, s => ({ ...s, ranSinceBackup: true }))
    d.restic.backup.mockRejectedValue(new Error('no'))
    await caught(stoppedBackup(NAME, {}, d))
    expect(backupState(NAME)!.ranSinceBackup).toBe(true)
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
  it("none of one brought back from another server's backups, which may still make them; nothing stopped", async () => {
    updateBackupState(NAME, s => ({ ...s, foreign: { enabled: true } }))
    for (const backup of [() => stoppedBackup(NAME, {}, d), () => stoppedBackup(NAME, { safety: true, keepHeld: true }, d), () => uploadAhead(NAME, d)]) {
      await expect(backup()).rejects.toThrow(/restore-backups/)
    }
    expect(log).toEqual([])
    expect(d.restic.backup).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
  })
  it('one at a time per sandbox', async () => {
    const first = stoppedBackup(NAME, {}, d)
    const err = await caught(stoppedBackup(NAME, {}, d))
    expect(err.message).toContain('already')
    expect(isBusy(NAME, err)).toBe(true)
    await expect(uploadAhead(NAME, d)).rejects.toBeInstanceOf(BusyError)
    await first
    await stoppedBackup(NAME, {}, d)
  })
})

// A slot's hour: a storage that is slow to answer must not make it any later
describe('to be stopped before a time', () => {
  const late = { stopBefore: new Date('2026-12-09T03:05:00Z') }
  const slow = () => d.restic.ready.mockImplementation(async () => { vi.setSystemTime('2026-12-09T03:05:01Z') })

  it('that has passed: it is not stopped, and that is no failure', async () => {
    slow()
    await expect(stoppedBackup(NAME, late, d)).rejects.toBeInstanceOf(TooLateError)
    expect(d.stop).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
    expect(backupState(NAME)!.last).toBeUndefined()
  })
  it('one asleep is backed up at any time', async () => {
    slow()
    asleep()
    await stoppedBackup(NAME, late, d)
    expect(d.restic.backup).toHaveBeenCalledTimes(1)
  })
  it('in time', () => stoppedBackup(NAME, late, d))
  it('the window is handed to the stop; past it there (the wait for quiet), nothing stopped, nothing started, no failure', async () => {
    d.stop.mockRejectedValueOnce(new TooLateError('It could not be stopped in time'))
    await expect(stoppedBackup(NAME, late, d)).rejects.toBeInstanceOf(TooLateError)
    expect(d.stop.mock.calls[0][2]).toEqual(late.stopBefore)
    expect(d.resume).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
    expect(backupState(NAME)!.last).toBeUndefined()
  })
  it('put off for want of quiet: a running one is not started again (it never stopped)', async () => {
    d.stop.mockRejectedValueOnce(new QuietTimeoutError(NAME))
    await expect(stoppedBackup(NAME, {}, d)).rejects.toBeInstanceOf(QuietTimeoutError)
    expect(d.resume).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
  })
})

// Purgatorium may be stopped at any time: until the hold its slot is still to be dealt with
describe('the slot it is for', () => {
  const slot = new Date('2026-12-09T03:00:00Z')
  const handled = () => backupState(NAME)!.handledSlot

  it('is dealt with from the hold on', async () => {
    d.sandbox.mockImplementationOnce(async name => { expect(handled()).toBeUndefined(); return sandboxMeta({ name }) })
    d.stop.mockImplementationOnce(async () => { expect(handled()).toBe(slot.toISOString()); box!.status = 'exited' })
    await stoppedBackup(NAME, { slot }, d)
    expect(d.stop).toHaveBeenCalledTimes(1)
    expect(handled()).toBe(slot.toISOString())
  })
  it('or when it fails before that', async () => {
    d.restic.ready.mockRejectedValue(new Error('no'))
    await caught(stoppedBackup(NAME, { slot }, d))
    expect(backupState(NAME)).toMatchObject({ handledSlot: slot.toISOString(), last: { result: 'failed' } })
  })
  it.each<[string, () => unknown]>([
    ['held', () => holdSandbox(NAME, 'restore', false)],
    ['late', () => vi.setSystemTime('2026-12-09T04:00:01Z')],
  ])('not when it is %s', async (_, set) => {
    d.sandbox.mockImplementationOnce(async name => { set(); return sandboxMeta({ name }) })
    await caught(stoppedBackup(NAME, { slot, stopBefore: new Date('2026-12-09T04:00:00Z') }, d))
    expect(handled()).toBeUndefined()
  })
  it('if that cannot be written (a full disk), it is not stopped', async () => {
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to).endsWith('backup.json')) throw new Error('ENOSPC'); rename(from, to) })
    expect((await caught(stoppedBackup(NAME, { slot }, d))).message).toBe('ENOSPC')
    expect(d.stop).not.toHaveBeenCalled()
    expect(holdOf(NAME)).toBeNull()
  })
})

describe('what is no failed backup', () => {
  it.each<[string, () => unknown]>([
    ['held', () => holdSandbox(NAME, 'restore', false)],
    ['deleted', () => removeOnce(NAME, () => new Promise(r => setTimeout(() => r(''), MIN)))],
  ])('one that is being %s by then', async (_, set) => {
    d.sandbox.mockImplementationOnce(async name => { set(); return sandboxMeta({ name }) })
    const err = await caught(stoppedBackup(NAME, {}, d))
    expect(isBusy(NAME, err)).toBe(true)
    expect(backupState(NAME)!.last).toBeUndefined()
    expect(console.error).not.toHaveBeenCalled()
    expect(d.stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(MIN)
  })
  it('nor is every error one', () => expect(isBusy(NAME, new Error('no'))).toBe(false))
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
  it.each(['volumes', 'sandbox', 'state'] as const)('a Docker that does not answer (%s): given up, it is not stopped', async what => {
    d[what].mockImplementation(never)
    const err = caught(stoppedBackup(NAME, {}, d))
    await vi.advanceTimersByTimeAsync(15 * MIN + 1)
    expect((await err).message).toContain('15m')
    expect(d.stop).not.toHaveBeenCalled()
    failed(expect.stringContaining('15m'))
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
    expect(log.slice(-2)).toEqual(['release', 'resume'])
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
  it('a backup that ends after it was given up on is none: it is to be forgotten', async () => {
    let end!: (r: { id: string; added: number }) => void
    d.restic.backup.mockImplementation(() => new Promise(r => { end = r }))
    await gaveUp(stoppedBackup(NAME, {}, d))
    end({ id: snap('1a7e'), added: 1 })
    await vi.waitFor(() => expect(backupState(NAME)!.unwanted).toEqual([snap('1a7e')]))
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
      expect(d.stop.mock.calls[0].slice(0, 2)).toEqual([NAME, since])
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
  it('its backup is to be forgotten, and made once more', async () => {
    startedDuring(1)
    const e = await stoppedBackup(NAME, {}, d)
    expect(log).toEqual(['ready', 'hold', 'stop', 'backup', 'stop', 'backup', 'release', 'resume'])
    expect(e.id).toBe(snap('a2'))
    expect(backupState(NAME)).toMatchObject({ unwanted: [snap('a1')], backups: [e] })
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
    expect(backupState(NAME)).toMatchObject({ last: { result: 'failed' }, backups: [], unwanted: [snap('a1'), snap('a2')] })
    expect(log.slice(-2)).toEqual(['release', 'resume'])
  })
  it('also before a restore, and what is to be forgotten from before stays so', async () => {
    updateBackupState(NAME, s => ({ ...s, unwanted: [snap(1)] }))
    startedDuring(1)
    const e = await stoppedBackup(NAME, { safety: true, keepHeld: true }, d)
    expect(backupState(NAME)).toMatchObject({ unwanted: [snap(1), snap('a1')], backups: [e] })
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
  it('that takes a day is given up', async () => {
    let signal!: AbortSignal
    d.restic.backup.mockImplementation(o => { signal = o.signal!; return endless(o) })
    const err = caught(uploadAhead(NAME, d))
    await vi.advanceTimersByTimeAsync(DAY - 1000)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect((await err).message).toContain('24h')
    await stoppedBackup(NAME, {}, fakes())
  })
  it('also if it cannot be aborted, or does not get that far', async () => {
    for (const set of [() => d.restic.backup.mockImplementation(never), () => d.volumes.mockImplementation(never)]) {
      set()
      const err = caught(uploadAhead(NAME, d))
      await vi.advanceTimersByTimeAsync(DAY + 2 * MIN)
      expect((await err).message).toContain('24h')
    }
  })
  it('gives way to a stopped backup', async () => {
    d.restic.backup.mockImplementationOnce(endless)
    const ahead = caught(uploadAhead(NAME, d))
    await reached(d.restic.backup)
    await stoppedBackup(NAME, {}, d)
    expect(await ahead).toBeInstanceOf(BusyError)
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
  const at = () => ({ config: null, restic: d.restic, resume: vi.fn<RunDeps['resume']>(async name => { log.push(`resume ${name}`) }), settle: vi.fn(async (name: string) => { log.push(`settle ${name}`) }) })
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
    expect(log).toEqual(['cleanUp', 'release', 'settle p9m-ran', 'migrate', 'resume p9m-ran'])
    expect(deps.resume).toHaveBeenCalledWith('p9m-ran', true)
  })
  it('a stop the killed Purgatorium left under way is ended before the start; a failed one keeps nothing down', async () => {
    hold('p9m-ran', 'backup', true)
    hold('p9m-slept', 'backup', false)
    hold('p9m-restored', 'restore', true)
    log.length = 0
    const deps = { ...at(), settle: vi.fn(async (name: string) => { log.push(`settle ${name}`); throw new Error('no daemon') }) }
    await recoverBackups(migrate, deps)
    expect(deps.settle.mock.calls).toEqual([['p9m-ran']])
    expect(log.slice(log.indexOf('settle p9m-ran'))).toEqual(['settle p9m-ran', 'migrate', 'resume p9m-ran'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no daemon'))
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
    expect(log).toEqual(['release', 'settle p9m-ran', 'migrate', 'resume p9m-ran'])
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
    expect(log).toEqual(['release', 'settle p9m-ran', 'migrate', 'resume p9m-ran'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('1m'))
  })
  it('a stop that does not end keeps nothing down either', async () => {
    hold('p9m-ran', 'backup', true)
    log.length = 0
    const done = recoverBackups(migrate, { ...at(), settle: vi.fn(never) })
    await vi.advanceTimersByTimeAsync(MIN + 1)
    await done
    expect(log).toEqual(['cleanUp', 'release', 'migrate', 'resume p9m-ran'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('stopping it before its start again'))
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
