import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-scheduler-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('BACKUP_UPKEEP_FILE', path.join(root, 'backup-upkeep.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

import { backupScheduler, dueActions, startBackupScheduler, type BoxView, type SchedulerDeps } from '../../../services/backup/scheduler'
import { BusyError, QuietTimeoutError, recoverHolds, stoppedBackup, TooLateError, type RunDeps } from '../../../services/backup/run'
import { backupState, newBackupState, type BackupEntry, type BackupState } from '../../../services/backup/state'
import { recordDeleted } from '../../../services/backup/stateWrite'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import type { Restic, Snapshot } from '../../../services/backup/restic'
import { HeldError, holdOf } from '../../../services/hold'
import { holdSandbox } from '../../../services/holdWrite'
import { removeOnce } from '../../../services/removing'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { sandboxMeta } from '../../helpers/sandboxMeta'
import { tempAuditLog } from '../../helpers/auditLog'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const DAILY = { cron: '0 3 * * *', timeZone: 'UTC' }
const snap = (n: number | string) => String(n).padStart(64, '0')
/** A time of 9 December 2026; '8 03:00': of the 8th */
const at = (time: string) => {
  const [, day = '9', t] = /^(?:(\d+) )?(.+)$/.exec(time)!
  return new Date(`2026-12-${day.padStart(2, '0')}T${t.length === 5 ? `${t}:00` : t}Z`)
}
const iso = (time: string) => at(time).toISOString()
const entry = (time: string, over: Partial<BackupEntry> = {}): BackupEntry => ({ id: snap(Date.parse(iso(time))), at: iso(time), stoppedMs: 1, ...over })

/** Backed up yesterday */
const stateOf = (over: Partial<BackupState> = {}): BackupState => {
  const backups = over.backups ?? [entry('8 03:04')]
  return { ...newBackupState(DAILY, at('1 12:00')), aheadAt: iso('8 01:20'), handledSlot: iso('8 03:00'), backups, tidied: backups[0]?.id, ...over }
}
/** Uploaded for 03:00 */
const READY = { aheadAt: iso('01:20') }

describe('what is due', () => {
  const box = (over: Partial<BoxView> = {}, state: Partial<BackupState> = {}): BoxView => ({ name: 'p9m-a', state: stateOf(state), running: true, lastRanAt: null, held: false, ...over })
  const due = (now: string, over: Partial<BoxView> = {}, state: Partial<BackupState> = {}) => dueActions(at(now), [box(over, state)])
  const NONE = { backups: [], aheadAt: undefined, handledSlot: undefined }
  const asleep = (ran: string) => ({ running: false, lastRanAt: at(ran) })

  it('long before its time: nothing', () => expect(due('00:30')).toEqual([]))
  it('two hours before: the upload ahead, once', () => {
    expect(due('00:59:59')).toEqual([])
    expect(due('01:00')).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'ahead' }])
    expect(due('02:59')).toMatchObject([{ action: 'ahead' }])
    expect(due('01:30', {}, READY)).toEqual([])
    expect(due('01:30', { running: false })).toEqual([])
  })
  it('never backed up: the upload ahead at any time, once', () => {
    for (const now of ['00:30', '03:30', '17:00']) {
      expect(due(now, {}, { ...NONE, enabledAt: iso('00:10') })).toContainEqual({ name: 'p9m-a', slot: null, action: 'ahead' })
    }
    expect(due('00:30', {}, { ...NONE, enabledAt: iso('00:10'), aheadAt: iso('00:20') })).toEqual([])
    expect(due('00:30', { running: false }, { ...NONE, enabledAt: iso('00:10') })).toEqual([])
  })
  it('at its time, uploaded: the stop', () => {
    expect(due('02:59:59', {}, READY)).toEqual([])
    for (const now of ['03:00', '03:30', '04:00']) expect(due(now, {}, READY)).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'stop' }])
  })
  it('at its time, not uploaded: it waits', () => expect(due('03:30')).toEqual([]))
  it('an hour later, not uploaded: missed', () => {
    expect(due('04:00')).toEqual([])
    expect(due('04:01')).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'missed', reason: expect.stringContaining('upload') }])
  })
  it('an hour later, uploaded: missed, the queue was long', () =>
    expect(due('04:01', {}, READY)).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'missed', reason: expect.stringContaining('queue') }]))
  it('Purgatorium was down: one that runs missed it, however many times', () => {
    expect(due('09:00')).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'missed', reason: expect.stringContaining('Purgatorium was not running') }])
    expect(due('12 09:00', {}, READY)).toEqual([{ name: 'p9m-a', slot: at('12 03:00'), action: 'missed', reason: expect.any(String) }])
  })
  it('one asleep is backed up however late, without an upload ahead', () => {
    for (const now of ['03:00', '09:00', '11 09:00']) expect(due(now, asleep('8 12:00'))).toMatchObject([{ action: 'stop' }])
  })
  it('asleep since its last backup: nothing new', () =>
    expect(due('03:00', asleep('8 02:00'))).toEqual([{ name: 'p9m-a', slot: at('03:00'), action: 'nothing_new' }]))
  it('in deep sleep: only if it was seen running since', () => {
    const deep = { running: false, lastRanAt: null }
    expect(due('03:00', deep)).toMatchObject([{ action: 'nothing_new' }])
    expect(due('03:00', deep, { ranSinceBackup: true })).toMatchObject([{ action: 'stop' }])
  })
  it('asleep without a backup yet: always backed up', () => {
    expect(due('03:00', { running: false }, NONE)).toMatchObject([{ action: 'stop' }])
    // That of a restore does not count: it goes after seven days
    expect(due('03:00', asleep('8 02:00'), { backups: [entry('8 03:04', { safetyUntil: iso('15 03:04') })] })).toMatchObject([{ action: 'stop' }])
  })
  it('a slot that was dealt with is not due again, also when the clock jumps back', () => {
    const done = { ...READY, handledSlot: iso('03:00') }
    for (const now of ['03:05', '02:30', '03:00']) {
      expect(due(now, {}, done)).toEqual([])
      expect(due(now, asleep('8 12:00'), done)).toEqual([])
    }
    expect(due('8 04:30', {}, { handledSlot: iso('03:00') })).toEqual([])
  })
  // A clock that was far ahead, and was put right
  it('times more than a day ahead say nothing', () => {
    const later = '2036-01-01T03:00:00.000Z'
    const wrong = [entry('8 03:04', { at: later })]
    for (const over of [{ handledSlot: later }, { enabledAt: later }, { backups: wrong }]) {
      expect(due('03:00', {}, { ...READY, ...over })).toMatchObject([{ action: 'stop' }])
    }
    expect(due('03:00', asleep('8 12:00'), { backups: [...wrong, entry('8 03:04')] })).toMatchObject([{ action: 'stop' }])
    expect(due('03:00', asleep('8 02:00'), { backups: [...wrong, entry('8 03:04')] })).toMatchObject([{ action: 'nothing_new' }])
    expect(due('01:30', {}, { aheadAt: later })).toMatchObject([{ action: 'ahead' }])
    expect(due('01:30', {}, { handledSlot: later })).toMatchObject([{ action: 'ahead' }])
    expect(due('00:30', {}, { ...NONE, enabledAt: iso('00:10'), aheadAt: later })).toMatchObject([{ slot: null, action: 'ahead' }])
    // A day ahead it may be a small jump back
    expect(due('03:00', {}, { ...READY, handledSlot: iso('10 03:00') })).toEqual([])
  })
  it('nor one that was backed up since (Back up now)', () => {
    expect(due('03:30', {}, { ...READY, backups: [entry('03:20')] })).toEqual([])
    expect(due('03:30', {}, { ...READY, backups: [entry('02:50')] })).toMatchObject([{ action: 'stop' }])
    expect(due('03:30', {}, { ...READY, backups: [entry('03:20', { safetyUntil: iso('16 03:20') }), entry('8 03:04')] })).toMatchObject([{ action: 'stop' }])
  })
  it('off or held: nothing', () => {
    for (const now of ['01:00', '03:00', '04:01']) {
      expect(due(now, {}, { enabled: false })).toEqual([])
      expect(due(now, { held: true })).toEqual([])
    }
  })
  it('turned on just after its time: from the next one', () => {
    const on = { ...NONE, ...READY, enabledAt: iso('03:00:30') }
    expect(due('03:01', {}, on)).toEqual([])
    expect(due('03:01', { running: false }, on)).toEqual([])
    expect(due('10 03:00', { running: false }, on)).toMatchObject([{ slot: at('10 03:00'), action: 'stop' }])
  })
  it('of every sandbox', () => {
    const all = ['p9m-a', 'p9m-b', 'p9m-c'].map(name => box({ name, held: name === 'p9m-b' }))
    expect(dueActions(at('01:00'), all).map(x => x.name)).toEqual(['p9m-a', 'p9m-c'])
  })
})

// ---- The queues

let now: Date
/** By sandbox: its status, and when its container was started */
let boxes: Map<string, { status: string; startedAt: string }>
let repo: Snapshot[]
const dirOf = (name: string) => path.join(root, 'sandboxes', 'a@b.c', name)
function make(name: string, over: Partial<BackupState> = {}, status = 'running', startedAt = iso('8 12:00')) {
  fs.mkdirSync(dirOf(name), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name), 'docker-compose.yml'), '')
  forgetSandboxDir()
  writeBackupState(name, stateOf(over))
  boxes.set(name, { status, startedAt })
}
/** Jobs that end when told to */
function jobs() {
  const open = new Map<string, { resolve: () => void; reject: (err: unknown) => void }>()
  const began: string[] = []
  const fn = vi.fn((name: string) => new Promise<void>((resolve, reject) => { began.push(name); open.set(name, { resolve, reject }) }))
  const take = (name: string) => { const job = open.get(name)!; open.delete(name); return job }
  return {
    fn, began,
    running: () => [...open.keys()],
    async end(name: string) { take(name).resolve(); await settle() },
    async fail(name: string, err: unknown = new Error('reason X')) { take(name).reject(err); await settle() },
  }
}
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }

let ups: ReturnType<typeof jobs>, stops: ReturnType<typeof jobs>
function fakeRestic() {
  return {
    snapshots: vi.fn<Restic['snapshots']>(async o => repo.filter(x => x.host === o?.backupId)),
    forget: vi.fn<Restic['forget']>(async ids => { repo = repo.filter(x => !ids.includes(x.id)) }),
    keepLast: vi.fn<Restic['keepLast']>(async () => {}),
    upkeep: vi.fn<Restic['upkeep']>(async () => {}),
    size: vi.fn<Restic['size']>(async () => 0),
  }
}
let r: ReturnType<typeof fakeRestic>
let deps: SchedulerDeps
let s: ReturnType<typeof backupScheduler>
const round = async (time?: string) => { if (time) now = at(time); await s.round(); await settle() }
const names = (n: number, prefix = 'p9m') => Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`)
const last = (name: string) => backupState(name)!.last
const logged = (text: string) => vi.mocked(console.error).mock.calls.filter(c => c.join(' ').includes(text))

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: at('03:00') })
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true })
  fs.writeFileSync(path.join(root, 'backup-upkeep.json'), JSON.stringify({ at: iso('8 12:00'), result: 'ok', storage: { size: 1, at: iso('8 12:30') } }))
  forgetSandboxDir()
  now = at('03:00')
  boxes = new Map()
  repo = []
  ups = jobs()
  stops = jobs()
  r = fakeRestic()
  deps = {
    now: () => now,
    config: () => ({ repository: '/mnt/backups', password: 'the-password', minIntervalMs: DAY, keep: 7, keepDeletedMs: 30 * DAY, maxStopMs: 30 * MIN, env: {} }),
    restic: () => r as unknown as Restic,
    sandboxes: vi.fn(async () => [...boxes].map(([name, b]) => ({ name, status: b.status }))),
    container: vi.fn(async (name: string) => boxes.get(name) ?? null),
    uploadAhead: ups.fn,
    webLive: () => true,
    // As in run.ts: whoever is held, busy or too late has not had its slot
    stoppedBackup: vi.fn(async (name: string, { slot }: { slot?: Date }) => {
      const had = () => { if (slot) updateBackupState(name, x => ({ ...x, handledSlot: slot.toISOString() })) }
      try { await stops.fn(name) } catch (err) {
        if (!(err instanceof BusyError || err instanceof HeldError || err instanceof TooLateError)) had()
        throw err
      }
      had()
    }),
  }
  s = backupScheduler(deps)
  s.start()
  await settle()
})
afterEach(() => { s.stop(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('the queues', () => {
  it('two uploads at once, then the next', async () => {
    for (const n of names(4)) make(n)
    await round('01:00')
    expect(ups.running()).toEqual(['p9m-1', 'p9m-2'])
    await round('01:01')
    await ups.end('p9m-2')
    expect(ups.began).toEqual(['p9m-1', 'p9m-2', 'p9m-3'])
    await ups.fail('p9m-1')
    expect(ups.began).toEqual(['p9m-1', 'p9m-2', 'p9m-3', 'p9m-4'])
    expect(stops.began).toEqual([])
  })
  it('two stops at once, whatever waits to be uploaded', async () => {
    for (const n of names(3, 'up')) make(n, { schedule: { cron: '0 5 * * *', timeZone: 'UTC' } })
    for (const n of names(3)) make(n, READY)
    await round('03:00')
    expect(ups.running()).toEqual(['up-1', 'up-2'])
    expect(stops.running()).toEqual(['p9m-1', 'p9m-2'])
    expect(deps.stoppedBackup).toHaveBeenCalledWith('p9m-1', { slot: at('03:00'), stopBefore: at('04:00') })
    await stops.end('p9m-1')
    expect(stops.running()).toEqual(['p9m-2', 'p9m-3'])
    expect(ups.began).toEqual(['up-1', 'up-2'])
  })
  it('one under way, or done, is not begun again', async () => {
    make('p9m-1', READY)
    await round()
    await round('03:01')
    await stops.fail('p9m-1')
    await round('03:02')
    expect(stops.began).toEqual(['p9m-1'])
  })
  it('one whose end cannot be noted (a full disk) comes again after ten minutes', async () => {
    make('p9m-1', { ...READY, ranSinceBackup: true })
    await round()
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC') })
    await stops.fail('p9m-1')
    await round('03:09')
    expect(stops.began).toHaveLength(1)
    await round('03:10')
    expect(stops.began).toHaveLength(2)
  })
  it.each<[string, 'ready' | 'backup', boolean]>([
    ['before it is held: its turn comes again', 'ready', true],
    ['after: that slot failed', 'backup', false],
  ])('Purgatorium is stopped %s', async (_, hangs, again) => {
    make('p9m-1', READY)
    fs.writeFileSync(path.join(dirOf('p9m-1'), 'docker-compose.yml'), 'services:\n  sandbox:\n    image: x\n')
    let end!: () => void
    const hang = vi.fn(() => new Promise<never>((_, reject) => { end = () => reject(new Error('no')) }))
    let status = 'running'
    const run: RunDeps = {
      config: deps.config()!,
      restic: { ready: hangs === 'ready' ? hang : async () => {}, backup: hang } as unknown as Restic,
      sandbox: async name => sandboxMeta({ name, owner: 'a@b.c', status }),
      state: async () => ({ status, startedAt: iso('8 12:00') }),
      volumes: async name => [`${name}_srv`],
      stop: async () => { status = 'exited' },
      resume: async () => { status = 'running' },
    }
    s.stop()
    s = backupScheduler({ ...deps, stoppedBackup: (name, opts) => stoppedBackup(name, opts, run) })
    s.start()
    await settle()
    expect(hang).toHaveBeenCalledTimes(1)
    s.stop()
    // What is on disk at that moment; the job that goes on here would be gone
    const disk = fs.readdirSync(dirOf('p9m-1')).map(f => [path.join(dirOf('p9m-1'), f), fs.readFileSync(path.join(dirOf('p9m-1'), f))] as const)
    end()
    await settle()
    fs.rmSync(dirOf('p9m-1'), { recursive: true })
    fs.mkdirSync(dirOf('p9m-1'))
    for (const [file, data] of disk) fs.writeFileSync(file, data)
    expect(holdOf('p9m-1') === null).toBe(again)

    await recoverHolds()
    s = backupScheduler(deps)
    s.start()
    await settle()
    expect(stops.began).toEqual(again ? ['p9m-1'] : [])
    if (!again) expect(last('p9m-1')).toMatchObject({ result: 'failed', message: expect.stringContaining('Purgatorium') })
  })
  it('a restore goes before every waiting stop, the first asked for first', async () => {
    for (const n of names(4)) make(n, READY)
    await round()
    const restores: string[] = []
    const restore = (n: string) => s.queueRestore(n, async () => { restores.push(n) })
    expect([restore('x'), restore('y'), restore('x')]).toEqual(['queued', 'queued', 'already'])
    await stops.end('p9m-1')
    expect(restores).toEqual(['x', 'y'])
    expect(stops.began).toEqual(['p9m-1', 'p9m-2', 'p9m-3'])
    expect(restore('x')).toBe('queued')
  })
  it('a restore that fails, or throws at once, leaves its place', async () => {
    for (let i = 0; i < 3; i++) expect(s.queueRestore(`x${i}`, () => { throw new Error('no') })).toBe('queued')
    const job = vi.fn(async () => {})
    s.queueRestore('y', job)
    await settle()
    expect(job).toHaveBeenCalledTimes(1)
  })
  it('a stop of a sandbox that is being restored comes after that', async () => {
    make('p9m-1', READY)
    let done!: () => void
    s.queueRestore('p9m-1', () => new Promise<void>(res => { done = res }))
    await round()
    expect(stops.began).toEqual([])
    done()
    await settle()
    expect(stops.began).toEqual(['p9m-1'])
  })
  it("the hour is looked at again when a stop's turn comes", async () => {
    for (const n of names(3)) make(n, READY)
    await round('03:50')
    now = at('04:01')
    await stops.end('p9m-1')
    expect(stops.began).toEqual(['p9m-1', 'p9m-2'])
    expect(backupState('p9m-3')).toMatchObject({ handledSlot: iso('03:00'), last: { at: iso('04:01'), result: 'missed', message: expect.stringContaining('queue') } })
  })
  it('so is whether it is still wanted', async () => {
    for (const n of names(6)) make(n, READY)
    await round()
    updateBackupState('p9m-3', x => ({ ...x, enabled: false }))
    holdSandbox('p9m-4', 'restore', true)
    Object.assign(boxes.get('p9m-5')!, { status: 'exited', startedAt: iso('7 12:00') })
    updateBackupState('p9m-5', x => ({ ...x, ranSinceBackup: undefined }))
    let deleted!: () => void
    const gone = removeOnce('p9m-6', () => new Promise(res => { deleted = () => res('') }))
    await stops.end('p9m-1')
    await stops.end('p9m-2')
    expect(stops.began).toEqual(['p9m-1', 'p9m-2'])
    expect(['p9m-3', 'p9m-4', 'p9m-6'].map(last)).toEqual([undefined, undefined, undefined])
    expect(last('p9m-5')).toEqual({ at: now.toISOString(), result: 'nothing_new' })
    deleted()
    await gone
  })
  it('a storage that is slow to answer: not stopped after the hour, but missed', async () => {
    make('p9m-1', READY)
    await round('03:59')
    now = at('04:02')
    await stops.fail('p9m-1', new TooLateError('it was too late'))
    expect(last('p9m-1')).toEqual({ at: iso('04:02'), result: 'missed', message: 'it was too late' })
    await round('04:03')
    expect(stops.began).toEqual(['p9m-1'])
  })
  it.each<[string, (name: string) => Error]>([
    ['held', name => new HeldError(name, { reason: 'restore', since: '', wasRunning: false, wakeAfter: false })],
    ['being backed up already', name => new BusyError(`${name} is being backed up already`)],
  ])('one that turns out to be %s: no failure, and its turn comes again', async (_, err) => {
    make('p9m-1', READY)
    await round()
    await stops.fail('p9m-1', err('p9m-1'))
    expect(backupState('p9m-1')).toMatchObject({ handledSlot: iso('8 03:00') })
    expect(last('p9m-1')).toBeUndefined()
    await round('03:01')
    expect(stops.began).toEqual(['p9m-1', 'p9m-1'])
  })
  it('a stop waits for the upload of that sandbox, not for others', async () => {
    for (const n of names(2)) make(n, { aheadAt: iso('00:30'), schedule: { cron: '0 3,4 * * *', timeZone: 'UTC' } })
    await round('01:30')
    expect(ups.running()).toEqual(['p9m-1', 'p9m-2'])
    for (const n of names(2)) boxes.get(n)!.status = 'exited'
    await round('03:00')
    expect(stops.began).toEqual([])
    await ups.end('p9m-2')
    expect(stops.began).toEqual(['p9m-2'])
  })
  it('an upload whose time has passed goes on, also one still waiting', async () => {
    for (const n of names(3)) make(n)
    await round('02:50')
    await round('04:01')
    expect(names(3).map(n => last(n)!.result)).toEqual(['missed', 'missed', 'missed'])
    expect(ups.running()).toEqual(['p9m-1', 'p9m-2'])
    await ups.end('p9m-1')
    expect(ups.running()).toEqual(['p9m-2', 'p9m-3'])
  })
  it('one that fell asleep, or was turned off, while it waited is not uploaded', async () => {
    for (const n of names(5)) make(n)
    await round('01:00')
    boxes.get('p9m-3')!.status = 'exited'
    updateBackupState('p9m-4', x => ({ ...x, enabled: false }))
    await ups.end('p9m-1')
    expect(ups.began).toEqual(['p9m-1', 'p9m-2', 'p9m-5'])
  })
  it('an upload that fails is tried again after ten minutes; why is logged once, and in the reason for the missed backup', async () => {
    make('p9m-1')
    await round('01:00')
    await ups.fail('p9m-1')
    await round('01:09')
    expect(ups.began).toHaveLength(1)
    await round('01:10')
    await ups.fail('p9m-1')
    expect(ups.began).toHaveLength(2)
    expect(logged('reason X')).toHaveLength(1)
    await round('04:01')
    expect(last('p9m-1')).toMatchObject({ result: 'missed', message: expect.stringMatching(/upload.*reason X/s) })
  })
  it('one that gave way is no failure', async () => {
    make('p9m-1')
    await round('01:00')
    await ups.fail('p9m-1', new BusyError('the upload ahead was ended'))
    await round('01:01')
    expect(ups.began).toHaveLength(2)
    expect(console.error).not.toHaveBeenCalled()
  })
})

describe('a round', () => {
  it('notes what was missed, and where there is nothing new, once', async () => {
    make('p9m-1')
    make('p9m-2', {}, 'exited', iso('7 12:00'))
    await round('04:01')
    expect(backupState('p9m-1')).toMatchObject({ handledSlot: iso('03:00'), last: { at: iso('04:01'), result: 'missed', message: expect.stringContaining('upload') } })
    expect(backupState('p9m-2')).toMatchObject({ handledSlot: iso('03:00'), last: { at: iso('04:01'), result: 'nothing_new' } })
    await round('04:02')
    expect(last('p9m-1')!.at).toBe(iso('04:01'))
    expect(stops.began).toEqual([])
  })
  it('a damaged backup.json does not stop it for the others, and is logged once', async () => {
    for (const n of names(3)) make(n, READY)
    make('p9m-4', { schedule: { cron: 'x', timeZone: 'UTC' } })
    fs.writeFileSync(path.join(dirOf('p9m-1'), 'backup.json'), '{')
    await round()
    await round('03:01')
    await round('03:02')
    expect(stops.began).toEqual(['p9m-2', 'p9m-3'])
    for (const name of ['p9m-1', 'p9m-4']) expect(logged(`${name}:`)).toHaveLength(1)
  })
  it('Docker that fails, or does not answer: the next one', async () => {
    s.stop()
    make('p9m-1', READY)
    vi.mocked(deps.sandboxes).mockRejectedValueOnce(new Error('no')).mockImplementationOnce(() => new Promise(() => {}))
    await round()
    const hanging = s.round()
    await vi.advanceTimersByTimeAsync(MIN + 1)
    await hanging
    expect(stops.began).toEqual([])
    await round('03:02')
    expect(stops.began).toEqual(['p9m-1'])
  })
  it('a Docker that does not say when one last ran: that is not "nothing new"', async () => {
    make('p9m-1', {}, 'exited')
    vi.mocked(deps.container).mockResolvedValueOnce(null)
    await round()
    expect(last('p9m-1')).toBeUndefined()
    await round('03:01')
    expect(stops.began).toEqual(['p9m-1'])
  })
  it('one being created or deleted, or without backups, is left alone', async () => {
    make('p9m-1', READY, 'creating')
    make('p9m-2', READY)
    boxes.set('p9m-3', { status: 'running', startedAt: '' })
    let deleted!: () => void
    const gone = removeOnce('p9m-2', () => new Promise(res => { deleted = () => res('') }))
    await round()
    expect(stops.began).toEqual([])
    expect(console.error).not.toHaveBeenCalled()
    deleted()
    await gone
  })
  describe('in deep sleep', () => {
    it('one that was seen running since its last backup is backed up', async () => {
      make('p9m-1')
      await round('8 13:00')
      expect(backupState('p9m-1')!.ranSinceBackup).toBe(true)
      boxes.set('p9m-1', { status: 'deep_sleep', startedAt: '' })
      await round('03:00')
      expect(stops.began).toEqual(['p9m-1'])
    })
    it('also one whose container had been started since, and one turned off then', async () => {
      make('p9m-1', {}, 'exited', iso('8 12:00'))
      make('p9m-2', { enabled: false })
      // A backup from when the clock was wrong
      make('p9m-3', { backups: [entry('8 03:04', { at: '2036-01-01T00:00:00Z' }), entry('8 03:04')] }, 'exited', iso('8 12:00'))
      await round('8 13:00')
      expect(names(3).map(n => backupState(n)!.ranSinceBackup)).toEqual([true, true, true])
    })
    it('one that was not has nothing new', async () => {
      make('p9m-1', {}, 'exited', iso('7 12:00'))
      await round('8 13:00')
      expect(backupState('p9m-1')!.ranSinceBackup).toBeUndefined()
      boxes.set('p9m-1', { status: 'deep_sleep', startedAt: '' })
      await round('03:00')
      expect(last('p9m-1')!.result).toBe('nothing_new')
    })
    // Backups were off for the whole server meanwhile: no round saw it run
    it.each([['deep_sleep'], ['exited']])('last-running.json says that it ran since (%s)', async status => {
      for (const [name, time] of [['p9m-1', '8 20:00'], ['p9m-2', '8 02:00']]) {
        make(name, {}, status, iso('7 12:00'))
        fs.writeFileSync(path.join(dirOf(name), 'last-running.json'), JSON.stringify({ at: iso(time) }))
      }
      await round('03:00')
      expect(stops.began).toEqual(['p9m-1'])
      expect(last('p9m-2')!.result).toBe('nothing_new')
    })
    it('a last-running.json that is missing or damaged says nothing', async () => {
      const texts = ['{', 'null', '{"at":"soon"}', '{"at":5}']
      for (const [i, text] of texts.entries()) {
        make(`p9m-${i}`, {}, 'deep_sleep')
        fs.writeFileSync(path.join(dirOf(`p9m-${i}`), 'last-running.json'), text)
      }
      make('p9m-none', {}, 'deep_sleep')
      for (const name of boxes.keys()) fs.writeFileSync(path.join(dirOf(name), 'apps.json'), '') // only an estimate
      await round('03:00')
      expect([...boxes.keys()].map(n => last(n)?.result)).toEqual(Array(5).fill('nothing_new'))
      expect(console.error).not.toHaveBeenCalled()
    })
    it('it is noted once, not in every round', async () => {
      make('p9m-1')
      await round('8 13:00')
      const rename = vi.spyOn(fs, 'renameSync')
      await round('8 13:01')
      expect(rename).not.toHaveBeenCalled()
    })
  })
})

describe('Back up now', () => {
  it('twice: the second is the first', () => {
    make('p9m-1')
    expect([s.backUpNow('p9m-1'), s.backUpNow('p9m-1')]).toEqual(['queued', 'already'])
  })
  it('uploads, then stops right away, whatever the time', async () => {
    make('p9m-1')
    now = at('12:00')
    s.backUpNow('p9m-1')
    await settle()
    expect([ups.running(), stops.began]).toEqual([['p9m-1'], []])
    expect(s.backUpNow('p9m-1')).toBe('already')
    await ups.end('p9m-1')
    expect(stops.running()).toEqual(['p9m-1'])
    expect(deps.stoppedBackup).toHaveBeenCalledWith('p9m-1', {})
    expect(s.backUpNow('p9m-1')).toBe('already')
    expect(s.queueRestore('p9m-1', async () => {})).toBe('already')
    await stops.end('p9m-1')
    expect(s.backUpNow('p9m-1')).toBe('queued')
  })
  it('of one asleep: no upload, and it does not wait for those of others', async () => {
    for (const n of names(2)) make(n)
    make('p9m-3', {}, 'exited', iso('7 12:00'))
    await round('01:00')
    s.backUpNow('p9m-3')
    await settle()
    expect(stops.running()).toEqual(['p9m-3'])
  })
  it('an upload under way goes on, and the stop follows it', async () => {
    make('p9m-1')
    await round('01:00')
    expect(s.backUpNow('p9m-1')).toBe('queued')
    await settle()
    expect(stops.began).toEqual([])
    await ups.end('p9m-1')
    expect(ups.began).toEqual(['p9m-1'])
    expect(stops.began).toEqual(['p9m-1'])
  })
  it('a stop that waits already is this one, also after its hour', async () => {
    for (const n of names(3)) make(n, READY)
    await round('03:50')
    expect(s.backUpNow('p9m-3')).toBe('queued')
    now = at('04:10')
    await stops.end('p9m-1')
    expect(stops.running()).toEqual(['p9m-2', 'p9m-3'])
    expect(ups.began).toEqual([])
  })
  it('of one that is being backed up or restored: already', async () => {
    make('p9m-1', READY)
    await round()
    expect(s.backUpNow('p9m-1')).toBe('already')
    s.queueRestore('p9m-2', () => new Promise(() => {}))
    expect(s.backUpNow('p9m-2')).toBe('already')
  })
  it('an upload that fails: it is not stopped, and that is shown', async () => {
    make('p9m-1')
    s.backUpNow('p9m-1')
    await settle()
    await ups.fail('p9m-1')
    expect(stops.began).toEqual([])
    expect(last('p9m-1')).toEqual({ at: now.toISOString(), result: 'failed', message: 'reason X' })
    expect(s.backUpNow('p9m-1')).toBe('queued')
  })
  it('one that gave way, or Docker that fails: it can be asked for again', async () => {
    make('p9m-1')
    s.backUpNow('p9m-1')
    await settle()
    await ups.fail('p9m-1', new BusyError('the upload ahead was ended'))
    expect(last('p9m-1')).toBeUndefined()
    vi.mocked(deps.sandboxes).mockRejectedValueOnce(new Error('Docker is away'))
    expect(s.backUpNow('p9m-1')).toBe('queued')
    await settle()
    expect(last('p9m-1')).toMatchObject({ result: 'failed', message: 'Docker is away' })
    expect(s.backUpNow('p9m-gone')).toBe('queued')
    await settle()
    expect(s.backUpNow('p9m-gone')).toBe('queued')
  })
  it('what was asked for is told until it is over', async () => {
    make('p9m-1')
    expect(s.askedOf('p9m-1')).toBeNull()
    s.backUpNow('p9m-1')
    expect(s.askedOf('p9m-1')).toBe('backup')
    await settle()
    await ups.end('p9m-1')
    expect(s.askedOf('p9m-1')).toBe('backup')
    await stops.end('p9m-1')
    expect(s.askedOf('p9m-1')).toBeNull()

    const ends: Array<() => void> = []
    for (const n of names(3)) s.queueRestore(n, () => new Promise<void>(r => { ends.push(r) }))
    expect(names(4).map(s.askedOf)).toEqual(['restore', 'restore', 'restore', null])
    ends[0]()
    await settle()
    expect(names(4).map(s.askedOf)).toEqual([null, 'restore', 'restore', null])
  })
  it('of one turned off', async () => {
    make('p9m-1', { enabled: false })
    s.backUpNow('p9m-1')
    await settle()
    await ups.end('p9m-1')
    expect(stops.began).toEqual(['p9m-1'])
  })
})

describe('old backups', () => {
  /** A backup was made, and nothing forgotten since */
  const untidy = (name: string) => {
    make(name, { tidied: undefined }, 'deep_sleep')
    const { backupId, backups: [made] } = backupState(name)!
    repo.push({ id: made.id, time: made.at, host: backupId, tags: ['p9m:backup'] })
  }
  const isTidy = (name: string) => { const { tidied, backups } = backupState(name)!; return tidied === backups[0].id }

  it('are forgotten when nothing is backed up, one sandbox after the other', async () => {
    make('p9m-1')
    await round('01:00')
    for (const n of names(2, 'old')) untidy(n)
    await round('01:01')
    expect(r.snapshots).not.toHaveBeenCalled()
    boxes.delete('p9m-1')
    await ups.end('p9m-1')
    expect(names(2, 'old').map(isTidy)).toEqual([true, true])
    expect(r.keepLast).toHaveBeenCalledTimes(2)
    await round('01:02')
    await round('01:03')
    expect(r.keepLast).toHaveBeenCalledTimes(2)
  })
  it('before the uploads that wait', async () => {
    untidy('old-1')
    for (const n of names(3)) make(n)
    let done!: () => void
    r.keepLast.mockImplementation(() => new Promise(res => { done = res }))
    await round('01:00')
    expect(r.keepLast).toHaveBeenCalledTimes(1)
    expect(ups.began).toEqual([])
    done()
    await settle()
    expect(ups.began).toEqual(['p9m-1', 'p9m-2'])
  })
  it('a stop that is due waits for the one command under way, not for the rest', async () => {
    for (const n of names(2, 'old')) {
      untidy(n)
      repo.push({ id: snap(n), time: iso('1 00:00'), host: backupState(n)!.backupId, tags: ['p9m:ahead'] })
    }
    let done!: () => void
    r.forget.mockImplementationOnce(() => new Promise(res => { done = res }))
    await round('00:30')
    expect(r.forget).toHaveBeenCalledTimes(1)
    make('p9m-1', READY)
    await round('03:00')
    const restore = vi.fn(async () => {})
    s.queueRestore('x', restore)
    await settle()
    expect([stops.began, restore.mock.calls]).toEqual([[], []])
    done()
    await settle()
    expect(stops.began).toEqual(['p9m-1'])
    expect(restore).toHaveBeenCalledTimes(1)
    expect(r.keepLast).not.toHaveBeenCalled()
    expect(r.snapshots).toHaveBeenCalledTimes(1)
    await stops.end('p9m-1')
    await round('03:01')
    expect(names(2, 'old').map(isTidy)).toEqual([true, true])
  })
  it('a storage that hangs: given up after five minutes', async () => {
    untidy('old-1')
    let signal!: AbortSignal
    r.keepLast.mockImplementation((_, __, sig) => { signal = sig!; return new Promise((_, reject) => sig!.addEventListener('abort', () => reject(sig!.reason))) })
    await round('00:30')
    make('p9m-1', READY)
    await round('03:00')
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(signal.aborted).toBe(true)
    expect(stops.began).toEqual(['p9m-1'])
    expect(isTidy('old-1')).toBe(false)
  })
  it('one that cannot even be aborted is left to itself', async () => {
    untidy('old-1')
    r.snapshots.mockImplementation(() => new Promise(() => {}))
    await round('00:30')
    make('p9m-1', READY)
    await round('03:00')
    await vi.advanceTimersByTimeAsync(6 * MIN)
    expect(stops.began).toEqual(['p9m-1'])
  })
  it('what fails is tried again after ten minutes, the others first, and logged once', async () => {
    for (const n of names(2, 'old')) untidy(n)
    const bad = backupState('old-1')!.backupId
    r.keepLast.mockImplementation(async id => { if (id === bad) throw new Error('in use') })
    for (const time of ['00:30', '00:31', '00:39']) await round(time)
    expect(r.keepLast).toHaveBeenCalledTimes(1)
    await round('00:40')
    expect(isTidy('old-2')).toBe(true)
    await round('00:51')
    expect(logged('in use')).toHaveLength(1)
    r.keepLast.mockResolvedValue()
    await round('01:05')
    expect(isTidy('old-1')).toBe(true)
  })
  it('nothing else waits for a storage that fails', async () => {
    untidy('old-1')
    r.snapshots.mockRejectedValue(new Error('in use'))
    make('p9m-1')
    await round('01:00')
    expect(ups.began).toEqual(['p9m-1'])
  })
  it('never a moment without an upload: after a day no new one begins before them', async () => {
    untidy('old-1')
    // Never backed up: an upload at any time
    for (const n of names(6)) make(n, { backups: [], aheadAt: undefined, handledSlot: undefined, enabledAt: iso('8 23:00') })
    r.keepLast.mockRejectedValueOnce(new Error('in use')) // its turn came then
    await round('8 23:30')
    expect(ups.running()).toEqual(['p9m-1', 'p9m-2'])
    await round('23:29')
    await ups.end('p9m-1')
    expect(ups.running()).toEqual(['p9m-2', 'p9m-3'])
    await round('23:31')
    await ups.end('p9m-2')
    expect(ups.running()).toEqual(['p9m-3'])
    await ups.end('p9m-3')
    expect(isTidy('old-1')).toBe(true)
    expect(ups.running()).toEqual(['p9m-4', 'p9m-5'])
  })
  it('of a deleted sandbox go after BACKUP_KEEP_DELETED', async () => {
    recordDeleted({ backupId: 'gone', name: 'p9m-x', owner: 'a@b.c', runtime: 'sysbox', deletedAt: iso('1 00:00'), backups: [] })
    repo.push({ id: snap(1), time: iso('1 00:00'), host: 'gone', tags: ['p9m:backup'] }, { id: snap(2), time: iso('1 00:00'), host: 'unknown', tags: ['p9m:backup'] })
    make('p9m-1')
    await round('30 12:00')
    expect(r.forget).not.toHaveBeenCalled()
    await round('31 00:00')
    expect(r.forget).toHaveBeenCalledTimes(1)
    expect(repo.map(x => x.id)).toEqual([snap(2)])
  })
})

describe('the weekly upkeep', () => {
  const FILE = path.join(root, 'backup-upkeep.json')
  const result = () => JSON.parse(fs.readFileSync(FILE, 'utf8'))
  // A week after the last one
  const due = '15 12:01'
  const made = entry('15 03:04')
  const idle = { aheadAt: iso('15 01:20'), handledSlot: iso('15 03:00'), backups: [made], tidied: made.id }

  it('once a week, when nothing else is done', async () => {
    make('p9m-1', idle)
    await round('15 11:59')
    expect(r.upkeep).not.toHaveBeenCalled()
    await round(due)
    expect(r.upkeep).toHaveBeenCalledTimes(1)
    expect(result()).toMatchObject({ at: iso(due), result: 'ok' })
    await round('15 12:02')
    expect(r.upkeep).toHaveBeenCalledTimes(1)
  })
  it('not with a slot in the next three hours', async () => {
    make('p9m-1', { ...idle, schedule: { cron: '0 15 * * *', timeZone: 'UTC' }, handledSlot: iso('14 15:00') })
    await round('15 12:30')
    expect(r.upkeep).not.toHaveBeenCalled()
    updateBackupState('p9m-1', x => ({ ...x, enabled: false }))
    await round('15 12:31')
    expect(r.upkeep).toHaveBeenCalledTimes(1)
  })
  it('not during a job', async () => {
    make('p9m-1', { ...idle, backups: [], aheadAt: undefined })
    await round(due)
    expect(ups.running()).toEqual(['p9m-1'])
    expect(r.upkeep).not.toHaveBeenCalled()
  })
  it('the first one with the first backups: an empty server has no repository to check', async () => {
    fs.rmSync(FILE)
    make('p9m-1', { backups: [], enabled: false })
    await round(due)
    expect(r.upkeep).not.toHaveBeenCalled()
    updateBackupState('p9m-1', x => ({ ...x, ...idle }))
    await round('15 12:02')
    expect(r.upkeep).toHaveBeenCalledTimes(1)
  })
  it.each([[due], ['22 13:01']])('old backups that cannot be forgotten do not hold it up (%s)', async time => {
    make('p9m-1', { ...idle, tidied: undefined })
    r.snapshots.mockRejectedValue(new Error('a snapshot is damaged'))
    await round(time)
    expect(r.upkeep).toHaveBeenCalledTimes(1)
    expect(result()).toMatchObject({ at: iso(time), result: 'ok' })
    expect(r.snapshots).toHaveBeenCalledTimes(1)
    now = new Date(now.getTime() + 10 * MIN)
    await round()
    expect(r.snapshots).toHaveBeenCalledTimes(2)
    expect(r.upkeep).toHaveBeenCalledTimes(1)
  })
  it.each([[true], [false]])('after the backups of deleted sandboxes, also without any others (one before: %s)', async before => {
    if (!before) fs.rmSync(FILE)
    recordDeleted({ backupId: 'gone', name: 'p9m-x', owner: 'a@b.c', runtime: 'sysbox', deletedAt: '2026-11-01T00:00:00Z', backups: [] })
    repo.push({ id: snap(1), time: iso('1 00:00'), host: 'gone', tags: ['p9m:ahead'] })
    await round(due)
    await round('15 12:02')
    expect(repo).toEqual([])
    expect(r.upkeep).toHaveBeenCalledTimes(1)
    expect(r.forget.mock.invocationCallOrder[0]).toBeLessThan(r.upkeep.mock.invocationCallOrder[0])
    // and from then on
    await round('23 12:02')
    expect(r.upkeep).toHaveBeenCalledTimes(2)
  })
  it('one that fails is kept and logged, and tried again a day later', async () => {
    make('p9m-1', idle)
    r.upkeep.mockRejectedValue(new Error('a pack is damaged'))
    await round(due)
    expect(result()).toMatchObject({ at: iso(due), result: 'failed', message: 'a pack is damaged' })
    expect(logged('a pack is damaged')).toHaveLength(1)
    await round('15 23:00')
    expect(r.upkeep).toHaveBeenCalledTimes(1)
    await round('16 12:02')
    expect(r.upkeep).toHaveBeenCalledTimes(2)
  })
  describe('overdue', () => {
    /** A slot every hour, and nothing new at any */
    const hourly = { schedule: { cron: '0 * * * *', timeZone: 'UTC' } }
    const box = () => make('p9m-1', { ...idle, ...hourly }, 'deep_sleep')

    it('after 14 days: half an hour without a slot will do', async () => {
      box()
      await round('22 11:59')
      await round('22 12:30')
      expect(r.upkeep).not.toHaveBeenCalled()
      await round('22 13:01')
      expect(r.upkeep).toHaveBeenCalledTimes(1)
      expect(result()).toMatchObject({ at: iso('22 13:01'), result: 'ok' })
    })
    it('still not during a job', async () => {
      box()
      make('p9m-2', { ...idle, backups: [], aheadAt: undefined })
      await round('22 13:01')
      expect(ups.running()).toEqual(['p9m-2'])
      expect(r.upkeep).not.toHaveBeenCalled()
    })
    it('one that failed does not count', async () => {
      box()
      r.upkeep.mockRejectedValueOnce(new Error('no'))
      await round('22 13:01')
      await round('23 13:02')
      expect(r.upkeep).toHaveBeenCalledTimes(2)
    })
    it('without one yet: 14 days after the first backup, also when that is gone', async () => {
      fs.rmSync(FILE)
      make('p9m-1', hourly, 'deep_sleep')
      await round('8 12:01')
      const newer = entry('20 03:04')
      updateBackupState('p9m-1', x => ({ ...x, backups: [newer], tidied: newer.id }))
      s.stop()
      s = backupScheduler(deps) // Purgatorium was restarted
      now = at('22 03:01')
      s.start()
      await settle()
      expect(r.upkeep).not.toHaveBeenCalled()
      await round('22 04:01')
      expect(r.upkeep).toHaveBeenCalledTimes(1)
    })
    it('what comes due waits for it', async () => {
      let end!: () => void, signal!: AbortSignal
      r.upkeep.mockImplementation(sig => { signal = sig!; return new Promise(res => { end = res }) })
      box()
      await round('22 12:01')
      make('p9m-2', { ...idle, aheadAt: iso('22 11:30'), schedule: { cron: '0 13 * * *', timeZone: 'UTC' } })
      make('p9m-3', { ...idle, aheadAt: iso('22 10:30'), schedule: { cron: '0 14 * * *', timeZone: 'UTC' } })
      await round('22 13:00')
      expect(signal.aborted).toBe(false)
      expect([stops.began, ups.began]).toEqual([[], []])
      end()
      await settle()
      expect([stops.began, ups.began]).toEqual([['p9m-2'], ['p9m-3']])
    })
    it('or is missed', async () => {
      r.upkeep.mockImplementation(() => new Promise(() => {}))
      box()
      await round('22 12:01')
      make('p9m-2', { ...idle, aheadAt: iso('22 11:30'), schedule: { cron: '0 13 * * *', timeZone: 'UTC' } })
      await round('22 13:00')
      await round('22 14:01')
      expect(last('p9m-2')!.result).toBe('missed')
      expect(stops.began).toEqual([])
    })
    it.each<[string, () => unknown]>([
      ['a restore', () => s.queueRestore('x', async () => {})],
      ['Back up now', () => s.backUpNow('p9m-1')],
    ])('%s still ends it: someone waits for that', async (_, ask) => {
      let signal!: AbortSignal
      r.upkeep.mockImplementation(sig => { signal = sig!; return new Promise(() => {}) })
      box()
      await round('22 12:01')
      ask()
      await settle()
      expect(signal.aborted).toBe(true)
    })
  })
  it('that cannot be noted on a full disk is not repeated every minute', async () => {
    make('p9m-1', idle)
    fs.rmSync(FILE)
    fs.mkdirSync(FILE)
    for (const time of [due, '15 12:02', '15 12:30', '15 18:00']) await round(time)
    expect(r.upkeep).toHaveBeenCalledTimes(1)
  })
  describe('under way', () => {
    let signal!: AbortSignal
    beforeEach(() => {
      r.upkeep.mockImplementation(sig => { signal = sig!; return new Promise((_, reject) => sig!.addEventListener('abort', () => reject(sig!.reason))) })
      make('p9m-1', idle)
    })
    it.each<[string, () => unknown, () => string[]]>([
      ['Back up now', () => s.backUpNow('p9m-1'), () => ups.began],
      ['a restore', () => s.queueRestore('p9m-1', () => stops.fn('p9m-1')), () => stops.began],
    ])('%s ends it: no result', async (_, ask, began) => {
      await round(due)
      ask()
      await settle()
      expect(signal.aborted).toBe(true)
      expect(began()).toEqual(['p9m-1'])
      expect(result().at).toBe(iso('8 12:00'))
      expect(console.error).not.toHaveBeenCalled()
    })
    it('a first upload waits for it', async () => {
      await round(due)
      make('p9m-2', { backups: [], aheadAt: undefined, enabledAt: iso('15 12:01:30') })
      await round('15 12:02')
      expect(signal.aborted).toBe(false)
      expect(ups.began).toEqual([])
    })
    it('unless it is asked for with Back up now', async () => {
      await round(due)
      make('p9m-2', { backups: [], aheadAt: undefined, enabledAt: iso('15 12:01:30') })
      await round('15 12:02')
      s.backUpNow('p9m-2')
      await settle()
      expect(ups.began).toEqual(['p9m-2'])
    })
    it('it is given up after twelve hours', async () => {
      await round(due)
      s.stop()
      await vi.advanceTimersByTimeAsync(12 * HOUR)
      expect(result()).toMatchObject({ result: 'failed', message: expect.stringContaining('12h') })
    })
  })
})

describe("the storage's size", () => {
  const FILE = path.join(root, 'backup-upkeep.json')
  const noted = () => JSON.parse(fs.readFileSync(FILE, 'utf8')).storage
  const made = entry('15 03:04')
  const idle = { aheadAt: iso('15 01:20'), handledSlot: iso('15 03:00'), backups: [made], tidied: made.id }
  const warned = (text: string) => vi.mocked(console.warn).mock.calls.filter(c => c.join(' ').includes(text))
  const measured = (size: number, time: string) => fs.writeFileSync(FILE, JSON.stringify({ at: iso('8 12:00'), result: 'ok', storage: { size, at: iso(time) } }))

  it('is measured after each upkeep that went well', async () => {
    measured(1, '8 12:30')
    make('p9m-1', idle)
    r.size.mockResolvedValue(3_400_000_000)
    await round('15 12:01')
    expect(r.size.mock.invocationCallOrder[0]).toBeGreaterThan(r.upkeep.mock.invocationCallOrder[0])
    expect(noted()).toEqual({ size: 3_400_000_000, at: iso('15 12:01') })
    await round('15 12:02')
    expect(r.size).toHaveBeenCalledTimes(1)
  })
  it('not after one that failed', async () => {
    measured(1, '8 12:30')
    make('p9m-1', idle)
    r.upkeep.mockRejectedValue(new Error('a pack is damaged'))
    await round('15 12:01')
    expect(r.size).not.toHaveBeenCalled()
    expect(noted()).toEqual({ size: 1, at: iso('8 12:30') })
  })
  it('one that cannot be measured keeps the last size, is logged, and fails no upkeep', async () => {
    measured(1, '8 12:30')
    make('p9m-1', idle)
    r.size.mockRejectedValue(new Error('the index is damaged'))
    await round('15 12:01')
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8'))).toMatchObject({ at: iso('15 12:01'), result: 'ok', storage: { size: 1, at: iso('8 12:30') } })
    expect(warned('the index is damaged')).toHaveLength(1)
    expect(logged('the index is damaged')).toHaveLength(0)
  })
  it('without one yet: measured soon, without waiting for the upkeep; again a day after one that failed', async () => {
    fs.writeFileSync(FILE, JSON.stringify({ at: iso('8 12:00'), result: 'ok' }))
    const early = entry('8 03:04')
    make('p9m-1', { backups: [early], tidied: early.id, enabled: false })
    r.size.mockRejectedValueOnce(new Error('no luck'))
    await round('9 12:01')
    expect(r.size).toHaveBeenCalledTimes(1)
    expect(r.upkeep).not.toHaveBeenCalled()
    expect(warned('no luck')).toHaveLength(1)
    await round('9 18:00')
    expect(r.size).toHaveBeenCalledTimes(1)
    r.size.mockResolvedValue(5)
    await round('10 12:02')
    expect(r.size).toHaveBeenCalledTimes(2)
    expect(noted()).toEqual({ size: 5, at: iso('10 12:02') })
    await round('11 12:03')
    expect(r.size).toHaveBeenCalledTimes(2)
  })
  it('not on an empty server: it has no repository yet', async () => {
    fs.rmSync(FILE)
    make('p9m-1', { backups: [], enabled: false })
    await round('15 12:01')
    expect(r.size).not.toHaveBeenCalled()
  })
})

describe("Purgatorium's start", () => {
  it('jobs asked for before it wait for it', async () => {
    s.stop()
    s = backupScheduler(deps)
    make('p9m-1', {}, 'exited')
    s.backUpNow('p9m-1')
    const restore = vi.fn(async () => {})
    s.queueRestore('x', restore)
    await settle()
    expect([stops.began, restore.mock.calls]).toEqual([[], []])
    s.start()
    await settle()
    expect(stops.began).toEqual(['p9m-1'])
    expect(restore).toHaveBeenCalledTimes(1)
  })
  it('a round at once, then every minute', async () => {
    expect(deps.sandboxes).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(deps.sandboxes).toHaveBeenCalledTimes(3)
  })
  it('without BACKUP_REPOSITORY: no round, no timer', async () => {
    s.stop()
    const list = vi.mocked(deps.sandboxes).mockClear()
    s = backupScheduler({ ...deps, config: () => null })
    s.start()
    vi.stubEnv('BACKUP_REPOSITORY', '')
    startBackupScheduler()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(list).not.toHaveBeenCalled()
  })
})

describe('the audit log', () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => { log = tempAuditLog() })
  afterEach(() => log.close())
  const taken = async () => (await log.events()).map(e => [e.action, e.outcome, e.channel, e.actor.sub, e.target, e.detail])

  it('backup.taken by the schedule: the backup id, ok; one that fails: failed', async () => {
    const stopped = deps.stoppedBackup
    s.stop()
    s = backupScheduler({ ...deps, stoppedBackup: async (name, opts) => { await stopped(name, opts); return { id: snap(7), at: now.toISOString(), stoppedMs: 1 } } })
    s.start()
    await settle()
    for (const n of names(2)) make(n, READY)
    await round()
    await stops.end('p9m-1')
    await stops.fail('p9m-2')
    expect(await taken()).toEqual([
      ['backup.taken', 'ok', 'system', 'system', { kind: 'sandbox', name: 'p9m-1', owner: 'admin' }, { backup_id: snap(7), trigger: 'schedule' }],
      ['backup.taken', 'failed', 'system', 'system', { kind: 'sandbox', name: 'p9m-2', owner: 'admin' }, { trigger: 'schedule' }],
    ])
  })
  it("a web that does not follow the executor's events: put off, nothing held or stopped", async () => {
    s.stop()
    s = backupScheduler({ ...deps, webLive: () => false })
    s.start()
    await settle()
    make('p9m-1', READY)
    await round()
    expect(deps.stoppedBackup).not.toHaveBeenCalled()
    expect((await log.events()).map(e => [e.action, e.outcome, e.target?.name, (e.detail as { trigger?: string })?.trigger])).toEqual([['backup.deferred', 'ok', 'p9m-1', 'schedule']])
  })
  it('a web that does not go quiet: put off; twice in a row, no hold for a while (5 min, then longer)', async () => {
    make('p9m-1', READY)
    make('p9m-2', READY)
    await round()
    await stops.fail('p9m-1', new QuietTimeoutError('p9m-1'))
    await settle()
    await stops.fail('p9m-2', new QuietTimeoutError('p9m-2'))
    await settle()
    make('p9m-3', READY)
    await round()
    // The third is put off without a hold: the pause after two timeouts
    expect(vi.mocked(deps.stoppedBackup).mock.calls.map(c => c[0])).not.toContain('p9m-3')
    expect((await log.events()).filter(e => e.action === 'backup.deferred').map(e => e.target?.name).sort()).toEqual(['p9m-1', 'p9m-2', 'p9m-3'])
    expect((await log.events()).some(e => e.action === 'backup.taken')).toBe(false)
  })
  it('backup.taken for Back up now: trigger request; one too late or busy: nothing', async () => {
    make('p9m-1', {}, 'exited', iso('7 12:00'))
    s.backUpNow('p9m-1')
    await settle()
    await stops.end('p9m-1')
    make('p9m-2', {}, 'exited', iso('7 12:00'))
    s.backUpNow('p9m-2')
    await settle()
    await stops.fail('p9m-2', new BusyError('busy'))
    expect(await taken()).toEqual([
      ['backup.taken', 'ok', 'system', 'system', { kind: 'sandbox', name: 'p9m-1', owner: 'admin' }, { trigger: 'request' }],
    ])
  })
  it('backup.restore.finished when a restore ends: ok or failed', async () => {
    s.queueRestore('p9m-1', async () => {})
    s.queueRestore('p9m-2', async () => { throw new Error('no') })
    await settle()
    expect((await log.events()).map(e => [e.action, e.outcome, e.target?.name])).toEqual([
      ['backup.restore.finished', 'ok', 'p9m-1'],
      ['backup.restore.finished', 'failed', 'p9m-2'],
    ])
  })
})
