import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-upkeep-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('BACKUP_UPKEEP_FILE', path.join(root, 'backup-upkeep.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

import { expire, expired, lastUpkeep, measureStorage, noteFirstBackup, noteUpkeep, storageSize, tidy, tidyDue, upkeepDue, upkeepOverdue } from '../../../services/backup/upkeep'
import { backupState, deletedSandboxes, newBackupState, type BackupEntry } from '../../../services/backup/state'
import { recordDeleted } from '../../../services/backup/stateWrite'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import { ResticError, type Restic, type Snapshot } from '../../../services/backup/restic'
import { failHold, holdSandbox, releaseHold } from '../../../services/holdWrite'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { tempAuditLog } from '../../helpers/auditLog'

const NAME = 'p9m-shop'
const HOUR = 3_600_000
const DAY = 24 * HOUR
const now = new Date('2026-12-09T12:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const dirOf = (name: string) => path.join(root, 'sandboxes', 'a@b.c', name)
const snap = (n: number | string) => String(n).padStart(64, '0')

let id: string
/** What the repository holds */
let snapshots: Snapshot[]
let log: string[]
/** n: also how many hours old it is */
const snapshot = (n: number | string, tag: string, host = id, hours = Number(n)): Snapshot => ({ id: snap(n), time: ago(hours * HOUR), host, tags: [tag, `name:${NAME}`] })
const entry = (n: number, over: Partial<BackupEntry> = {}): BackupEntry => ({ id: snap(n), at: ago(n * HOUR), stoppedMs: 1, ...over })
const until = (ms: number) => ({ safetyUntil: new Date(now.getTime() + ms).toISOString() })

function fakeRestic() {
  return {
    snapshots: vi.fn<Restic['snapshots']>(async () => snapshots),
    forget: vi.fn<Restic['forget']>(async ids => { log.push('forget'); snapshots = snapshots.filter(x => !ids.includes(x.id)) }),
    keepLast: vi.fn<Restic['keepLast']>(async () => { log.push('keepLast') }),
  }
}
let restic: ReturnType<typeof fakeRestic>
let config: { keep: number; keepDeletedMs: number }
let turn: { signal: AbortSignal; mayGoOn: () => boolean }
const storage = () => ({ config, restic: restic as unknown as Restic })
const run = () => tidy(NAME, now, storage(), turn)
const list = (...backups: BackupEntry[]) => updateBackupState(NAME, s => ({ ...s, backups }))
const listed = () => backupState(NAME)!.backups.map(b => b.id)
const forgotten = () => restic.forget.mock.calls.flatMap(c => c[0]).sort()
const isDue = () => tidyDue(NAME, backupState(NAME)!, now)

function make(name: string) {
  fs.mkdirSync(dirOf(name), { recursive: true })
  forgetSandboxDir()
  const state = newBackupState({ cron: '0 3 * * *', timeZone: 'UTC' })
  writeBackupState(name, state)
  return state.backupId
}

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  id = make(NAME)
  snapshots = []
  log = []
  restic = fakeRestic()
  config = { keep: 7, keepDeletedMs: 30 * DAY }
  turn = { signal: new AbortController().signal, mayGoOn: () => true }
})
afterEach(() => { vi.restoreAllMocks() })

describe('whether old backups are to be forgotten', () => {
  it("never, of one brought back from another server's backups that may still be made there", async () => {
    list(entry(1), entry(2), entry(3, until(-DAY)))
    updateBackupState(NAME, s => ({ ...s, foreign: { enabled: true }, unwanted: [snap(9)] }))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:backup'), snapshot(3, 'p9m:safety'), snapshot(9, 'p9m:ahead')]
    config.keep = 1
    expect(isDue()).toBe(false)
    await run()
    expect(restic.snapshots).not.toHaveBeenCalled()
    expect(log).toEqual([])
  })
  it('with a backup newer than the last time', async () => {
    expect(isDue()).toBe(false)
    list(entry(1))
    snapshots = [snapshot(1, 'p9m:backup')]
    expect(isDue()).toBe(true)
    await run()
    expect(isDue()).toBe(false)
    list(entry(0), entry(1))
    expect(isDue()).toBe(true)
  })
  it('with one that is no backup, or a safety one past its day', async () => {
    list(entry(1), entry(2, until(DAY)))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:safety')]
    await run()
    updateBackupState(NAME, s => ({ ...s, unwanted: [snap(9)] }))
    expect(isDue()).toBe(true)
    await run()
    expect(isDue()).toBe(false)
    expect(tidyDue(NAME, backupState(NAME)!, new Date(now.getTime() + DAY))).toBe(true)
  })
  it('if not, the storage is not asked', async () => {
    await run()
    expect(restic.snapshots).not.toHaveBeenCalled()
  })
  it('a sandbox without backups, or gone', async () => {
    await tidy('p9m-none', now, storage(), turn)
    expect(restic.snapshots).not.toHaveBeenCalled()
  })
})

describe('what is kept', () => {
  it('the uploads ahead from before the last backup go; never those of another id', async () => {
    list(entry(2))
    snapshots = [snapshot(1, 'p9m:ahead'), snapshot(2, 'p9m:backup'), snapshot(3, 'p9m:ahead'), snapshot(4, 'other'), snapshot(5, 'p9m:ahead'),
      snapshot(6, 'p9m:backup', 'another'), snapshot(7, 'p9m:ahead', 'another')]
    await run()
    expect(restic.snapshots).toHaveBeenCalledWith({ backupId: id, signal: turn.signal })
    // Not 1: the next backup is short because of it
    expect(forgotten()).toEqual([snap(3), snap(5)])
    expect(restic.keepLast).toHaveBeenCalledWith(id, 7, turn.signal)
    expect(log).toEqual(['forget', 'keepLast'])
  })
  it('one that is no backup does not make an upload ahead an old one', async () => {
    updateBackupState(NAME, s => ({ ...s, unwanted: [snap(1)] }))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:ahead')]
    await run()
    expect(forgotten()).toEqual([snap(1)])
  })
  // After a lost server or a disk rolled back, backup.json is older than the repository
  it('backups that backup.json does not list stay: only keepLast, by age, forgets a backup', async () => {
    config.keep = 3
    list(entry(1), entry(5), entry(6))
    snapshots = [1, 2, 3, 5, 6].map(n => snapshot(n, 'p9m:backup')).concat(snapshot(4, 'p9m:safety'))
    await run()
    expect(forgotten()).toEqual([])
    expect(restic.keepLast.mock.calls).toEqual([[id, 3, turn.signal]])
    // That keeps 1, 2 and 3, so two of the listed are gone
    expect(listed()).toEqual([snap(1)])
  })
  it('the list shows what is really kept: the newest BACKUP_KEEP, and the safety ones until their day', async () => {
    config.keep = 2
    list(entry(0), entry(1, until(DAY)), entry(2), entry(3), entry(4, until(-DAY)), entry(5, until(DAY)))
    // In no order; 5 is not there any more
    snapshots = [snapshot(3, 'p9m:backup'), snapshot(4, 'p9m:safety'), snapshot(0, 'p9m:backup'), snapshot(2, 'p9m:backup'), snapshot(1, 'p9m:safety')]
    await run()
    expect(listed()).toEqual([snap(0), snap(1), snap(2)])
    expect(forgotten()).toEqual([snap(4)])
    expect(restic.keepLast).toHaveBeenCalledWith(id, 2, turn.signal)
  })
  // All there is of what the sandbox held before it
  it('the backup that a failed restore began with stays, however long that takes', async () => {
    list(entry(1), entry(2, until(-DAY)))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:safety')]
    holdSandbox(NAME, 'restore', true)
    failHold(NAME, 'no')
    await run()
    expect(listed()).toEqual([snap(1), snap(2)])
    expect(forgotten()).toEqual([])
    expect(isDue()).toBe(false)
    releaseHold(NAME)
    expect(isDue()).toBe(true)
    await run()
    expect(forgotten()).toEqual([snap(2)])
  })
  it("the list gets each backup's size as restic gives it, and what it added with the uploads ahead before it", async () => {
    const sized = (s: Snapshot, size: number | null, added: number | null) => ({ ...s, size, added })
    list(entry(1), entry(3), entry(5, { size: 7, added: 1 }), entry(7))
    snapshots = [
      sized(snapshot(1, 'p9m:backup'), 4000, 30), sized(snapshot(2, 'p9m:ahead'), 3900, 500),
      sized(snapshot(3, 'p9m:backup'), 3800, 20), sized(snapshot(4, 'p9m:ahead'), 3700, 100), sized(snapshot(4.5, 'p9m:ahead', id, 4.5), 3700, 50),
      sized(snapshot(5, 'p9m:backup'), 3600, 10), sized(snapshot(6, 'p9m:safety'), 3000, 5), snapshot(7, 'p9m:backup'),
      sized(snapshot(8, 'p9m:ahead', 'another'), 1, 999),
    ]
    await run()
    expect(backupState(NAME)!.backups.map(b => [b.size, b.added])).toEqual([
      [4000, 530], // with the upload ahead between 3 and it
      [3800, 170],
      [7, 1], // it had them already
      [undefined, undefined], // made by a restic before 0.17
    ])
  })
  it('a backup missing from the repository is not shown', async () => {
    list(entry(1), entry(2))
    snapshots = [snapshot(1, 'p9m:backup')]
    await run()
    expect(listed()).toEqual([snap(1)])
  })
  it('the list is written before anything is forgotten', async () => {
    config.keep = 1
    list(entry(0), entry(1), entry(2, until(-DAY)))
    snapshots = [snapshot(0, 'p9m:backup'), snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:safety')]
    restic.forget.mockImplementation(async () => expect(listed()).toEqual([snap(0)]))
    await run()
    expect(restic.keepLast).toHaveBeenCalled()
  })
  it('a list of backups that cannot be had changes nothing', async () => {
    config.keep = 1
    list(entry(0), entry(1), entry(2, until(-DAY)))
    const before = backupState(NAME)
    restic.snapshots.mockRejectedValue(new ResticError('locked', 'in use'))
    await expect(run()).rejects.toThrow('in use')
    expect(backupState(NAME)).toEqual(before)
    expect(log).toEqual([])
  })
  it.each(['snapshots', 'forget', 'keepLast'] as const)('%s fails: it is still to be done', async what => {
    list(entry(1))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(3, 'p9m:ahead')]
    restic[what].mockRejectedValueOnce(new ResticError('locked', 'in use'))
    await expect(run()).rejects.toThrow('in use')
    expect(isDue()).toBe(true)
    if (what !== 'keepLast') expect(restic.keepLast).not.toHaveBeenCalled()
    await run()
    expect(isDue()).toBe(false)
    expect(forgotten()).toContain(snap(3))
  })
  it.each([['before forget', 0, []], ['before keepLast', 1, ['forget']]] as const)('a backup that comes due %s: the rest later', async (_, n, done) => {
    list(entry(1))
    snapshots = [snapshot(1, 'p9m:backup'), snapshot(3, 'p9m:ahead')]
    let asked = 0
    turn.mayGoOn = () => asked++ < n
    await run()
    expect(log).toEqual(done)
    expect(isDue()).toBe(true)
  })
  // Given up on, it may still get its answer, when a newer backup was made
  it('an answer that comes after it was given up on changes nothing', async () => {
    const abort = new AbortController()
    turn.signal = abort.signal
    list(entry(1))
    restic.snapshots.mockImplementation(async () => {
      abort.abort(new Error('it took longer than 5m'))
      list(entry(0), entry(1))
      return [snapshot(1, 'p9m:backup')]
    })
    await expect(run()).rejects.toThrow('5m')
    expect(listed()).toEqual([snap(0), snap(1)])
    expect(log).toEqual([])
  })
  it('a new sandbox of that name is left alone', async () => {
    const other = { ...newBackupState({ cron: '0 3 * * *', timeZone: 'UTC' }), backups: [entry(1), entry(2)] }
    list(entry(1))
    restic.snapshots.mockImplementation(async () => {
      fs.writeFileSync(path.join(dirOf(NAME), 'backup.json'), JSON.stringify(other))
      return [snapshot(1, 'p9m:backup')]
    })
    await expect(run()).rejects.toThrow('another sandbox')
    expect(backupState(NAME)).toEqual(other)
    expect(log).toEqual([])
  })

  describe('one that is no backup', () => {
    const unwanted = (...n: Array<number | string>) => updateBackupState(NAME, s => ({ ...s, unwanted: n.map(snap) }))

    it('is forgotten, and does not count among those kept', async () => {
      config.keep = 2
      list(entry(1), entry(3))
      unwanted(2)
      snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:backup'), snapshot(3, 'p9m:backup')]
      await run()
      expect(listed()).toEqual([snap(1), snap(3)])
      expect(forgotten()).toEqual([snap(2)])
      expect(log).toEqual(['forget', 'keepLast'])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
    it('and cannot be forgotten now: remembered, and not counted by keepLast meanwhile', async () => {
      list(entry(1))
      unwanted(2)
      snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:backup')]
      restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
      await expect(run()).rejects.toThrow('in use')
      expect(backupState(NAME)!.unwanted).toEqual([snap(2)])
      expect(restic.keepLast).not.toHaveBeenCalled()
      await run()
      expect(restic.forget).toHaveBeenLastCalledWith([snap(2)], turn.signal)
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
    it('and is gone already: no longer remembered', async () => {
      unwanted(2)
      await run()
      expect(forgotten()).toEqual([])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
    it('and is found meanwhile: still remembered', async () => {
      unwanted(2)
      snapshots = [snapshot(2, 'p9m:backup')]
      restic.forget.mockImplementationOnce(async () => { unwanted(2, 3) })
      await run()
      expect(backupState(NAME)!.unwanted).toEqual([snap(3)])
      expect(isDue()).toBe(true)
    })
    it('a safety one past its day that cannot be forgotten now is remembered too', async () => {
      list(entry(1), entry(2, until(-DAY)))
      snapshots = [snapshot(1, 'p9m:backup'), snapshot(2, 'p9m:safety')]
      restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
      await expect(run()).rejects.toThrow('in use')
      expect(backupState(NAME)).toMatchObject({ unwanted: [snap(2)], backups: [{ id: snap(1) }] })
      await run()
      expect(forgotten()).toEqual([snap(2), snap(2)])
      expect(backupState(NAME)!.unwanted).toBeUndefined()
    })
  })
})

describe('deleted sandboxes', () => {
  const deleted = (backupId: string, days: number) => recordDeleted({ backupId, name: NAME, owner: 'a@b.c', runtime: 'sysbox', deletedAt: ago(days * DAY), backups: [] })
  const due = () => expired(now, config).map(d => d.backupId)
  const recorded = () => deletedSandboxes().map(d => d.backupId)

  it('past BACKUP_KEEP_DELETED: every backup of it goes, whatever its tags, then its record', async () => {
    deleted('old', 30)
    deleted('new', 29)
    expect(due()).toEqual(['old'])
    snapshots = [snapshot(1, 'p9m:backup', 'old'), snapshot(2, 'p9m:ahead', 'old'), snapshot(3, 'p9m:safety', 'old'), snapshot(4, 'x', 'old'), snapshot(5, 'p9m:backup', 'new'), snapshot(6, 'p9m:backup')]
    await expire('old', now, storage(), turn)
    expect(restic.snapshots).toHaveBeenCalledWith({ backupId: 'old', signal: turn.signal })
    expect(forgotten()).toEqual([1, 2, 3, 4].map(snap))
    expect(recorded()).toEqual(['new'])
  })
  it('one that cannot be forgotten now stays recorded', async () => {
    deleted('old', 31)
    snapshots = [snapshot(1, 'p9m:backup', 'old')]
    restic.forget.mockRejectedValueOnce(new ResticError('locked', 'in use'))
    await expect(expire('old', now, storage(), turn)).rejects.toThrow('in use')
    turn.mayGoOn = () => false
    await expire('old', now, storage(), turn)
    expect(forgotten()).toEqual([snap(1)]) // the failed one
    expect(recorded()).toEqual(['old'])
  })
  it('an id that is neither on this server nor recorded as deleted is never forgotten', async () => {
    deleted('new', 1)
    snapshots = ['unknown', 'new', id].map((host, n) => snapshot(n, 'p9m:backup', host))
    for (const backupId of ['unknown', 'new', id]) await expire(backupId, now, storage(), turn)
    expect(due()).toEqual([])
    expect(restic.forget).not.toHaveBeenCalled()
  })
  it('one whose id a sandbox has is not deleted: its record goes', async () => {
    deleted(id, 31)
    deleted('old', 31)
    expect(due()).toEqual(['old'])
    expect(recorded()).toEqual(['old'])
  })
  it('also one that a sandbox has by the time the storage answers', async () => {
    deleted('old', 31)
    restic.snapshots.mockImplementation(async () => {
      updateBackupState(NAME, s => ({ ...s, backupId: 'old' }))
      return [snapshot(1, 'p9m:backup', 'old')]
    })
    await expire('old', now, storage(), turn)
    expect(restic.forget).not.toHaveBeenCalled()
    expect(recorded()).toEqual([])
  })
  it('none, while a backup.json cannot be read: it could be that id', async () => {
    deleted('old', 31)
    make('p9m-other')
    fs.writeFileSync(path.join(dirOf('p9m-other'), 'backup.json'), '{')
    expect(due).toThrow('p9m-other')
    await expect(expire('old', now, storage(), turn)).rejects.toThrow('p9m-other')
    expect(recorded()).toEqual(['old'])
    expect(restic.forget).not.toHaveBeenCalled()
  })
  it('without a date that can be read it stays', () => {
    recordDeleted({ backupId: 'x', name: NAME, owner: '', runtime: '', deletedAt: 'soon', backups: [] })
    expect(due()).toEqual([])
  })
})

describe('the weekly upkeep', () => {
  const later = (ms: number) => new Date(now.getTime() + ms)
  it('is due at first, a week after one that went well, a day after one that failed', () => {
    expect(lastUpkeep()).toBeNull()
    expect(upkeepDue(now)).toBe(true)
    noteUpkeep({ at: now.toISOString(), result: 'ok' })
    expect(lastUpkeep()).toEqual({ at: now.toISOString(), result: 'ok' })
    expect([7 * DAY - 1, 7 * DAY].map(ms => upkeepDue(later(ms)))).toEqual([false, true])
    noteUpkeep({ at: now.toISOString(), result: 'failed', message: 'x' })
    expect([DAY - 1, DAY].map(ms => upkeepDue(later(ms)))).toEqual([false, true])
  })
  it('is overdue 14 days after the last that went well; before one, after the first backup', () => {
    const at = (ms: number) => [upkeepOverdue(later(ms + 14 * DAY)), upkeepOverdue(later(ms + 14 * DAY + 1))]
    expect(at(0)).toEqual([false, false])
    noteFirstBackup(ago(0))
    expect(lastUpkeep()).toBeNull()
    expect(at(0)).toEqual([false, true])
    noteFirstBackup(ago(-DAY)) // only the first
    noteUpkeep({ at: later(5 * DAY).toISOString(), result: 'failed' })
    expect(at(0)).toEqual([false, true])
    noteUpkeep({ at: later(6 * DAY).toISOString(), result: 'ok' })
    expect(at(6 * DAY)).toEqual([false, true])
    noteUpkeep({ at: later(8 * DAY).toISOString(), result: 'failed' })
    expect(at(6 * DAY)).toEqual([false, true])
  })
  it('the size of the storage is noted with when it was measured, and kept by what else is noted', async () => {
    expect(storageSize()).toBeNull()
    await measureStorage({ size: async () => 3_400_000_000 }, turn.signal, () => now)
    expect(storageSize()).toEqual({ size: 3_400_000_000, at: now.toISOString() })
    noteUpkeep({ at: now.toISOString(), result: 'failed', message: 'x' })
    noteFirstBackup(ago(DAY))
    expect(storageSize()).toEqual({ size: 3_400_000_000, at: now.toISOString() })
    expect(lastUpkeep()).toEqual({ at: now.toISOString(), result: 'failed', message: 'x' })
  })
  it('a measurement that fails keeps the last one', async () => {
    await measureStorage({ size: async () => 5 }, turn.signal, () => now)
    await expect(measureStorage({ size: async () => { throw new ResticError('unreachable', 'gone') } }, turn.signal, () => now)).rejects.toThrow('gone')
    expect(storageSize()).toEqual({ size: 5, at: now.toISOString() })
  })
  it('a damaged file is none', () => {
    for (const text of ['{', '[]', 'null', '{}', '{"at":"soon","result":"ok"}']) {
      fs.writeFileSync(path.join(root, 'backup-upkeep.json'), text)
      expect(lastUpkeep()).toBeNull()
      expect(storageSize()).toBeNull()
    }
    fs.writeFileSync(path.join(root, 'backup-upkeep.json'), '{"storage":{"size":"3","at":"2026-12-09T12:00:00Z"}}')
    expect(storageSize()).toBeNull()
  })
})

describe('the audit log: backup.pruned', () => {
  let audit: ReturnType<typeof tempAuditLog>
  beforeEach(() => { audit = tempAuditLog() })
  afterEach(() => audit.close())
  const pruned = async () => (await audit.events()).map(e => [e.action, e.outcome, e.channel, e.actor.sub, e.target, e.detail])

  it('per sandbox that lost backups: how many', async () => {
    config.keep = 2
    list(entry(0), entry(1, until(DAY)), entry(2), entry(3), entry(4, until(-DAY)), entry(5, until(DAY)))
    snapshots = [snapshot(3, 'p9m:backup'), snapshot(4, 'p9m:safety'), snapshot(0, 'p9m:backup'), snapshot(2, 'p9m:backup'), snapshot(1, 'p9m:safety')]
    await run()
    // 3 and 4 go; 5 was not in the repository any more
    expect(await pruned()).toEqual([['backup.pruned', 'ok', 'system', 'system', { kind: 'sandbox', name: NAME, owner: 'admin' }, { removed: 2 }]])
  })
  it('none lost: nothing', async () => {
    list(entry(2))
    snapshots = [snapshot(1, 'p9m:ahead'), snapshot(2, 'p9m:backup'), snapshot(3, 'p9m:ahead')]
    await run()
    expect(await pruned()).toEqual([])
  })
  it("a deleted sandbox's backups past BACKUP_KEEP_DELETED", async () => {
    recordDeleted({ backupId: 'old', name: NAME, owner: 'a@b.c', runtime: 'sysbox', deletedAt: ago(31 * DAY), backups: [] })
    snapshots = [snapshot(1, 'p9m:backup', 'old'), snapshot(2, 'p9m:ahead', 'old'), snapshot(3, 'p9m:safety', 'old')]
    await expire('old', now, storage(), turn)
    expect(await pruned()).toEqual([['backup.pruned', 'ok', 'system', 'system', { kind: 'sandbox', name: NAME, owner: 'a@b.c' }, { removed: 2 }]])
  })
})
