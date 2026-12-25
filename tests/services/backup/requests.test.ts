import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-requests-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const scheduler = vi.hoisted(() => ({
  backUpNow: vi.fn(() => 'queued'),
  queueRestore: vi.fn<(name: string, job: () => Promise<unknown>) => string>(),
  askedOf: vi.fn<(name: string) => string | null>(),
  backupsLeftOff: vi.fn(() => false),
}))
vi.mock('../../../services/backup/scheduler', () => scheduler)
const run = vi.hoisted(() => ({ jobOf: vi.fn<(name: string) => string | null>() }))
vi.mock('../../../services/backup/run', () => run)
const restore = vi.hoisted(() => ({ restoreInPlace: vi.fn(async () => {}), runRestoreAsNew: vi.fn(async () => {}) }))
vi.mock('../../../services/backup/restore', () => restore)
// The name the server draws for a restore as new
const drawn = vi.hoisted(() => ({ name: vi.fn<() => string | null>() }))
vi.mock('../../../services/sandboxNames', async importActual => ({ ...await importActual<typeof import('../../../services/sandboxNames')>(), freeRawName: () => drawn.name() }))

import type { Actor } from '../../../services/backup/access'
import { askBackup, askRestore, beingMade, turnOff, turnOn } from '../../../services/backup/requests'
import { backupState, newBackupState } from '../../../services/backup/state'
import { recordDeleted } from '../../../services/backup/stateWrite'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import { copyConsent } from '../../../services/copyConsent'
import { grantCopyConsent } from '../../../services/executor/copies'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { resetJobsForTests } from '../../../services/backup/restoreJobs'
import { claimName, nameRemoved, startNameOwners } from '../../../services/executor/nameOwners'
import { holdSandbox } from '../../../services/holdWrite'

// The rest is in tests/routes/backups.test.ts: here what the page never asks for
const ann: Actor = { kind: 'session', sub: 'ann@x' }
const admin: Actor = { kind: 'principal', p: { sub: 'admin', role: 'admin', via: 'session' } }
const token: Actor = { kind: 'principal', p: { sub: 'ann@x', role: 'user', via: 'token', sandbox: 'p9m-shop' } }
const bobs: Actor = { kind: 'principal', p: { sub: 'bob@x', role: 'user', via: 'token' } }
const DAILY = { cron: '0 3 * * *', timeZone: 'UTC' }
const ID = '1'.padStart(64, '0')

function make(name: string, owner: string): void {
  const dir = path.join(root, 'sandboxes', owner, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "${owner}"\n`)
  forgetSandboxDir()
  writeBackupState(name, { ...newBackupState(DAILY), backups: [{ id: ID, at: '2026-12-08T03:00:00Z', stoppedMs: 1 }] })
}
const codeOf = (f: () => unknown) => { try { f(); return 'done' } catch (err) { return (err as { code?: string }).code } }
const asNew = (actor: Actor, name = 'copy') => { drawn.name.mockReturnValue(name); return codeOf(() => askRestore(actor, { sandbox: 'p9m-shop' }, ID, { how: 'restore_as_new' })) }
const inPlace = (actor: Actor, typed: string | null = null) => codeOf(() => askRestore(actor, { sandbox: 'p9m-shop' }, ID, { how: 'restore_in_place', typed }))
const settings = (actor: Actor) => [() => turnOn(actor, 'p9m-shop', DAILY), () => turnOff(actor, 'p9m-shop'), () => askBackup(actor, 'p9m-shop')].map(codeOf)

beforeEach(() => {
  resetJobsForTests()
  vi.stubEnv('BACKUP_REPOSITORY', 's3:x')
  vi.stubEnv('BACKUP_PASSWORD', 'p')
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true })
  make('p9m-shop', 'ann@x')
  scheduler.queueRestore.mockReset().mockReturnValue('queued')
  scheduler.askedOf.mockReset().mockReturnValue(null)
  run.jobOf.mockReset().mockReturnValue(null)
  drawn.name.mockReset().mockReturnValue('copy')
})
afterEach(() => { vi.restoreAllMocks() })

it('backups were left off at this start (a copy of an install that runs): refused, not queued for ever', () => {
  scheduler.backUpNow.mockClear(); scheduler.backupsLeftOff.mockReturnValue(true)
  expect(codeOf(() => askBackup(ann, 'p9m-shop'))).toBe('NOT_ALLOWED')
  expect(asNew(ann)).toBe('NOT_ALLOWED')
  scheduler.backupsLeftOff.mockReturnValue(false)
  expect(scheduler.backUpNow).not.toHaveBeenCalled(); expect(scheduler.queueRestore).not.toHaveBeenCalled()
})

describe("one brought back from another server's backups", () => {
  beforeEach(() => {
    scheduler.backUpNow.mockClear()
    const { backupId } = backupState('p9m-shop')!
    updateBackupState('p9m-shop', s => ({ ...s, enabled: false, foreign: { enabled: true } }))
    expect(backupState('p9m-shop')!.backupId).toBe(backupId)
  })
  it('its backups cannot be turned on, nor one made now, until the administrator confirms the old server is gone', () => {
    // The admin turns on only its own: Back up now
    for (const f of [() => turnOn(ann, 'p9m-shop', DAILY), () => askBackup(ann, 'p9m-shop'), () => askBackup(admin, 'p9m-shop')]) {
      let err: unknown
      try { f() } catch (e) { err = e }
      expect(err).toMatchObject({ code: 'NOT_ALLOWED', message: expect.stringMatching(/administrator.*restore-backups.*old server/) })
    }
    expect(backupState('p9m-shop')).toMatchObject({ enabled: false, foreign: { enabled: true } })
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
  })
  it('nor restored in place, which first backs it up; only one whose restore failed', () => {
    expect(inPlace(ann)).toBe('NOT_ALLOWED')
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
    holdSandbox('p9m-shop', 'restore', false, { remade: true })
    expect(inPlace(ann)).toBe('done')
  })
  it('turning them off, and a restore as a new sandbox, still can be done', () => {
    expect(codeOf(() => turnOff(ann, 'p9m-shop'))).toBe('done')
    expect(asNew(ann)).toBe('done')
  })
})

describe('a qemu sandbox', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(root, 'sandboxes', 'ann@x', 'p9m-shop', 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.runtime: qemu\n      p9m.owner: "ann@x"\n')
    scheduler.backUpNow.mockClear()
  })
  it('its backups cannot be turned on, made now, nor restored in place; turning off and a restore as a new sandbox can be done', () => {
    for (const f of [() => turnOn(ann, 'p9m-shop', DAILY), () => askBackup(ann, 'p9m-shop'), () => askBackup(admin, 'p9m-shop')]) {
      let err: unknown
      try { f() } catch (e) { err = e }
      expect(err).toMatchObject({ code: 'NOT_ALLOWED', message: 'Backups of qemu sandboxes are not available yet' })
    }
    expect(inPlace(ann)).toBe('NOT_ALLOWED')
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
    expect(codeOf(() => turnOff(ann, 'p9m-shop'))).toBe('done')
    expect(asNew(ann)).toBe('done')
  })
})

it('off on the server: nothing', () => {
  vi.stubEnv('BACKUP_REPOSITORY', '')
  expect([...settings(ann), asNew(ann), inPlace(ann)]).toEqual(Array(5).fill('OFF'))
})

describe('as new: nobody chooses the name', () => {
  const ask = (actor: Actor, way: object, of: { sandbox: string } | { backupId: string } = { sandbox: 'p9m-shop' }) => askRestore(actor, of, ID, way as never)
  const oldName = { how: 'restore_as_new', underOldName: true }
  const removed = (name: string, owner = 'ann@x', backupId = 'old') => recordDeleted({ backupId, name, owner, runtime: '', deletedAt: '2026-12-01T00:00:00Z', backups: [{ id: ID, at: '2026-12-01T00:00:00Z', stoppedMs: 1 }] })
  const job = async () => { await scheduler.queueRestore.mock.calls[0][1](); return (restore.runRestoreAsNew.mock.calls.at(-1) as unknown[])[0] }
  beforeEach(() => restore.runRestoreAsNew.mockClear())

  it('the server makes it, and a name sent with the request does not count', async () => {
    drawn.name.mockReturnValue('k3x9q2')
    expect(ask(ann, { how: 'restore_as_new', name: 'misleading' })).toMatchObject({ name: 'p9m-k3x9q2' })
    expect(await job()).toMatchObject({ raw: 'k3x9q2', name: 'p9m-k3x9q2' })
  })
  it("one that is taken, or was another user's, is drawn again; none free: try again", () => {
    claimName('bobs', 'bob@x')
    nameRemoved('bobs', 'bob@x')
    claimName('mine', 'ann@x'); nameRemoved('mine', 'ann@x')
    drawn.name.mockReturnValueOnce('shop').mockReturnValueOnce('bobs').mockReturnValueOnce('k3x9q2')
    expect(ask(ann, { how: 'restore_as_new' })).toMatchObject({ name: 'p9m-k3x9q2' })
    scheduler.queueRestore.mockClear()
    for (const name of ['mine', null]) {
      drawn.name.mockReturnValue(name)
      expect(codeOf(() => ask(ann, { how: 'restore_as_new' }))).toBe('BUSY')
    }
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })
  it("a removed one's under its old name: the name comes from the backup's record", async () => {
    removed('p9m-gone')
    expect(ask(ann, { ...oldName, name: 'misleading' }, { backupId: 'old' })).toMatchObject({ name: 'p9m-gone' })
    expect(await job()).toMatchObject({ raw: 'gone', name: 'p9m-gone' })
    expect(drawn.name).not.toHaveBeenCalled()
  })
  it("a removed one's without that choice: a new name", () => {
    removed('p9m-gone')
    expect(ask(ann, { how: 'restore_as_new' }, { backupId: 'old' })).toMatchObject({ name: 'p9m-copy' })
  })
  it("under its old name: not of one that is there, not when the name is taken again, not another's to take", () => {
    expect(() => ask(ann, oldName)).toThrow('There is a sandbox named shop already')
    removed('p9m-shop', 'ann@x', 'earlier')
    expect(() => ask(ann, oldName, { backupId: 'earlier' })).toThrow('There is a sandbox named shop already')
    removed('p9m-gone')
    claimName('gone', 'bob@x')
    nameRemoved('gone', 'bob@x')
    // Nobody can choose another here: not said so
    expect(() => ask(ann, oldName, { backupId: 'old' })).toThrow("gone belongs to another user's removed sandbox: restore it under a new name, or ask the admin to free it")
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })
  it('whose the names are cannot be read: unavailable, for a new name and for the old one', () => {
    removed('p9m-gone')
    const file = path.join(root, 'executor', 'name-owners.json')
    fs.rmSync(file, { force: true })
    fs.mkdirSync(file, { recursive: true })
    startNameOwners()
    try {
      for (const way of [oldName, { how: 'restore_as_new' }]) expect(codeOf(() => ask(ann, way, { backupId: 'old' }))).toBe('UNAVAILABLE')
    } finally { fs.rmSync(file, { recursive: true }); startNameOwners() }
  })
  it('a name in the record that is none: refused', () => {
    for (const [i, name] of ['p9m-Not A Name', 'p9m-../x', 'other-gone', 'p9m-'].entries()) {
      removed(name, 'ann@x', `bad${i}`)
      expect(codeOf(() => ask(ann, oldName, { backupId: `bad${i}` })), name).toBe('INVALID')
    }
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })
  it("only who may restore that backup: another's removed one is not there", () => {
    removed('p9m-theirs', 'bob@x')
    expect(codeOf(() => ask(ann, oldName, { backupId: 'old' }))).toBe('NOT_FOUND')
    expect(codeOf(() => ask(admin, oldName, { backupId: 'old' }))).toBe('NOT_ALLOWED')
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })
})

describe("the admin with another's", () => {
  it('turns it off and backs it up, but not on', () => {
    expect(codeOf(() => turnOn(admin, 'p9m-shop', { ...DAILY, cron: '0 4 * * *' }))).toBe('NOT_ALLOWED')
    expect(backupState('p9m-shop')!.schedule).toEqual(DAILY)
    expect(codeOf(() => askBackup(admin, 'p9m-shop'))).toBe('done')
    expect(codeOf(() => turnOff(admin, 'p9m-shop'))).toBe('done')
    expect(backupState('p9m-shop')!.enabled).toBe(false)
  })
  it('restores it in place, with no name to type', () => {
    expect(inPlace(admin, 'x')).toBe('INVALID')
    expect(inPlace(admin)).toBe('done')
  })
  // claimRestore uses it up: whatever is refused is refused before that
  it('as new: the permission is used for a restore, not for one that is refused', async () => {
    expect(asNew(admin)).toBe('CONSENT_REQUIRED')
    grantCopyConsent('p9m-shop', 'ann@x')
    expect(asNew(admin, 'shop')).toBe('BUSY')
    run.jobOf.mockReturnValue('stopped')
    expect(asNew(admin)).toBe('BUSY')
    run.jobOf.mockReturnValue(null)
    scheduler.askedOf.mockImplementation(n => n === 'p9m-copy' ? 'restore' : null)
    expect(asNew(admin)).toBe('BUSY')
    scheduler.askedOf.mockReturnValue(null)
    expect(codeOf(() => askRestore(admin, { sandbox: 'p9m-shop' }, 'x', { how: 'restore_as_new' }))).toBe('NO_BACKUP')
    expect(copyConsent('p9m-shop')).not.toBeNull()
    expect(asNew(admin)).toBe('done')
    expect(copyConsent('p9m-shop')).toBeNull()
    const { backupId } = backupState('p9m-shop')!
    // On the page of whoever gets it, not of the one it is made from
    expect([beingMade(backupId, 'ann@x'), beingMade(backupId, 'admin')]).toEqual([[], ['p9m-copy']])
    await scheduler.queueRestore.mock.calls[0][1]()
    // A job for the web to go on with: the new one's owner is whoever asked
    expect(restore.runRestoreAsNew).toHaveBeenCalledWith(expect.objectContaining({ backupId: backupState('p9m-shop')!.backupId, entryId: ID, raw: 'copy', name: 'p9m-copy', owner: 'admin' }))
  })
})

it("a token: nothing, and with another owner's not even that it is there", () => {
  expect([...settings(token), asNew(token), inPlace(token)]).toEqual(Array(5).fill('NOT_ALLOWED'))
  expect([...settings(bobs), asNew(bobs), inPlace(bobs)]).toEqual(Array(5).fill('NOT_FOUND'))
  expect(scheduler.queueRestore).not.toHaveBeenCalled()
})

it("by a sandbox's backup id: as by its name", () => {
  const { backupId } = backupState('p9m-shop')!
  const restoring = () => codeOf(() => askRestore(ann, { backupId }, ID, { how: 'restore_in_place', typed: 'shop' }))
  run.jobOf.mockReturnValue('stopped')
  expect(restoring()).toBe('BUSY')
  run.jobOf.mockReturnValue(null)
  expect(restoring()).toBe('done')
  // The name's owner is not a deleted one's
  recordDeleted({ backupId: 'old', name: 'p9m-shop', owner: 'bob@x', runtime: '', deletedAt: '2026-12-01T00:00:00Z', backups: [{ id: ID, at: '2026-12-01T00:00:00Z', stoppedMs: 1 }] })
  expect(codeOf(() => askRestore(ann, { backupId: 'old' }, ID, { how: 'restore_as_new' }))).toBe('NOT_FOUND')
})
