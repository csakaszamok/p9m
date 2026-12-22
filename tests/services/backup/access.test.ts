import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-access-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@x')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

import { deletedFor, mayBackup, sourceFor, sourceOf, type Actor, type BackupAction } from '../../../services/backup/access'
import { claimRestore } from '../../../services/backup/claim'
import { newBackupState } from '../../../services/backup/state'
import { recordDeleted } from '../../../services/backup/stateWrite'
import { writeBackupState } from '../../../services/backup/stateWrite'
import { copyConsent, copyHistory } from '../../../services/copyConsent'
import { grantCopyConsent } from '../../../services/executor/copies'
import { forgetSandboxDir } from '../../../services/sandboxPaths'

const ALL: BackupAction[] = ['see', 'enable', 'disable', 'now', 'restore_in_place', 'restore_as_new']
const ann: Actor = { kind: 'session', sub: 'ann@x' }
const bob: Actor = { kind: 'session', sub: 'bob@x' }
const token: Actor = { kind: 'principal', p: { sub: 'ann@x', role: 'user', via: 'token' } }
const boxToken: Actor = { kind: 'principal', p: { sub: 'ann@x', role: 'user', via: 'token', sandbox: 'p9m-shop' } }
const adminToken: Actor = { kind: 'principal', p: { sub: 'admin', role: 'admin', via: 'admin-token' } }
const adminSession: Actor = { kind: 'principal', p: { sub: 'admin', role: 'admin', via: 'session' } }
const boss: Actor = { kind: 'principal', p: { sub: 'boss@x', role: 'admin', via: 'session' } }

const snap = (n: number | string) => String(n).padStart(64, '0')
const dirOf = (name: string, owner: string) => path.join(root, 'sandboxes', owner, name)

/** A sandbox with one backup; its backup id. */
function make(name: string, owner: string, entry: string): string {
  fs.mkdirSync(dirOf(name, owner), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name, owner), 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "${owner}"\n`)
  forgetSandboxDir()
  const state = newBackupState({ cron: '0 3 * * *', timeZone: 'UTC' })
  writeBackupState(name, { ...state, backups: [{ id: entry, at: '2026-12-08T03:00:00Z', stoppedMs: 1 }] })
  return state.backupId
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true })
  forgetSandboxDir()
})
afterEach(() => { vi.restoreAllMocks() })

describe('who may do what', () => {
  const OTHERS: BackupAction[] = ['see', 'disable', 'now', 'restore_in_place']
  it.each<[string, Actor, string, BackupAction[]]>([
    ['the owner, in the browser', ann, 'ann@x', ALL],
    ['another user, in the browser', bob, 'ann@x', []],
    ["the admin on the users' page, another's", { kind: 'session', sub: 'admin' }, 'ann@x', []],
    ["the owner's token", token, 'ann@x', ['see']],
    ["another's token", token, 'bob@x', []],
    ["the owner's browser session in the console", { kind: 'principal', p: { sub: 'ann@x', role: 'user', via: 'session' } }, 'ann@x', ALL],
    ["another user's browser session in the console", { kind: 'principal', p: { sub: 'bob@x', role: 'user', via: 'session' } }, 'ann@x', []],
    ['the admin token, own', adminToken, 'admin', ALL],
    ["the admin token, another's", adminToken, 'ann@x', OTHERS],
    ["the admin, another's", adminSession, 'ann@x', OTHERS],
    ['an OIDC admin, own', boss, 'boss@x', ALL],
    // As for copying: an admin's sandbox needs no permission
    ["an OIDC admin, the local admin's", boss, 'admin', ALL],
    ["an OIDC admin's token, own", { kind: 'principal', p: { sub: 'boss@x', role: 'user', via: 'token' } }, 'boss@x', ['see']],
  ])('%s', (_, actor, owner, may) => {
    expect(ALL.filter(a => mayBackup(actor, owner, a))).toEqual(may)
  })
  it('a token limited to one sandbox sees that one only', () => {
    expect(ALL.filter(a => mayBackup(boxToken, 'ann@x', a, 'p9m-shop'))).toEqual(['see'])
    expect(ALL.filter(a => mayBackup(boxToken, 'ann@x', a, 'p9m-other'))).toEqual([])
    expect(ALL.filter(a => mayBackup(boxToken, 'ann@x', a))).toEqual([])
  })
})

describe('a backup to restore', () => {
  let id: string
  beforeEach(() => { id = make('p9m-shop', 'ann@x', snap(1)) })
  const deleted = (over: object = {}) => recordDeleted({ backupId: 'old', name: 'p9m-shop', owner: 'ann@x', runtime: 'sysbox', deletedAt: '2026-12-01T00:00:00Z', backups: [{ id: snap(9), at: '2026-11-30T03:00:00Z', stoppedMs: 1 }], ...over })
  const claim = (actor: Actor, from: { backupId: string; entryId: string }, how: 'restore_in_place' | 'restore_as_new' = 'restore_as_new') => claimRestore(actor, from, how)
  const refused = (code: string, f: () => unknown) => {
    let err: unknown
    try { f() } catch (e) { err = e }
    expect(err).toMatchObject({ code })
  }

  it("is its owner's", () => {
    for (const how of ['restore_in_place', 'restore_as_new'] as const) {
      expect(claim(ann, { backupId: id, entryId: snap(1) }, how)).toEqual({ backupId: id, name: 'p9m-shop', owner: 'ann@x', live: true, entry: expect.objectContaining({ id: snap(1) }) })
      refused('NOT_FOUND', () => claim(bob, { backupId: id, entryId: snap(1) }, how))
      refused('NOT_ALLOWED', () => claim(token, { backupId: id, entryId: snap(1) }, how))
      refused('NOT_ALLOWED', () => claim(boxToken, { backupId: id, entryId: snap(1) }, how))
    }
    expect(copyHistory('p9m-shop')).toEqual([])
  })
  it('is one that is listed, under its own id', () => {
    const other = make('p9m-other', 'bob@x', snap(2))
    for (const [backupId, entryId] of [[id, snap(2)], [other, snap(1)], [other, snap(2)], [id, 'latest'], ['', snap(1)], ['nobody', snap(1)]]) {
      refused('NOT_FOUND', () => claim(ann, { backupId, entryId }))
    }
  })
  it('of a deleted sandbox: as a new one only', () => {
    deleted()
    expect(claim(ann, { backupId: 'old', entryId: snap(9) })).toMatchObject({ name: 'p9m-shop', owner: 'ann@x', live: false })
    refused('NOT_ALLOWED', () => claim(ann, { backupId: 'old', entryId: snap(9) }, 'restore_in_place'))
    refused('NOT_FOUND', () => claim(bob, { backupId: 'old', entryId: snap(9) }))
    refused('NOT_FOUND', () => claim(ann, { backupId: 'old', entryId: snap(1) }))
    refused('NOT_FOUND', () => claim(ann, { backupId: id, entryId: snap(9) }))
  })
  // The worst that could happen
  it("the owner of a new sandbox with a former one's name gets nothing of that", () => {
    deleted({ owner: 'bob@x' })
    refused('NOT_FOUND', () => claim(ann, { backupId: 'old', entryId: snap(9) }))
    refused('NOT_FOUND', () => claim(bob, { backupId: id, entryId: snap(1) }))
    expect(claim(bob, { backupId: 'old', entryId: snap(9) }).owner).toBe('bob@x')
  })
  it("a record without an owner is nobody's", () => {
    deleted({ owner: undefined })
    refused('NOT_FOUND', () => claim(ann, { backupId: 'old', entryId: snap(9) }))
    refused('NOT_FOUND', () => claim(adminSession, { backupId: 'old', entryId: snap(9) }))
  })
  it("a deleted one's owner with $$ in it: written so by an earlier release it may be another's, so only the admin sees it", () => {
    const actors = (sub: string): Actor[] => [{ kind: 'session', sub }, { kind: 'principal', p: { sub, role: 'user', via: 'session' } }, { kind: 'principal', p: { sub, role: 'user', via: 'token' } }]
    deleted({ owner: 'a$$b@x' })
    for (const actor of [...actors('a$$b@x'), ...actors('a$b@x')]) {
      expect(deletedFor(actor)).toEqual([])
      refused('NOT_FOUND', () => sourceFor(actor, 'old'))
      refused('NOT_FOUND', () => claim(actor, { backupId: 'old', entryId: snap(9) }))
    }
    expect(deletedFor(adminSession).map(d => d.backupId)).toEqual(['old'])
    expect(sourceFor(adminSession, 'old').name).toBe('p9m-shop')
    // Whose it is is for the admin to say, on the server: never a sandbox of the admin's own
    expect(() => claim(adminSession, { backupId: 'old', entryId: snap(9) })).toThrow(/restore-backups/)
    // One $ is as it is
    deleted({ owner: 'a$b@x' })
    expect(claim(actors('a$b@x')[0], { backupId: 'old', entryId: snap(9) }).owner).toBe('a$b@x')
  })
  it("a live one's owner is from its own file: with $$ in it too, theirs", () => {
    const its = make('p9m-dollar', 'a$$$$b@x', snap(5))
    expect(claim({ kind: 'session', sub: 'a$$b@x' }, { backupId: its, entryId: snap(5) }).owner).toBe('a$$b@x')
    refused('NOT_FOUND', () => claim({ kind: 'session', sub: 'a$b@x' }, { backupId: its, entryId: snap(5) }))
  })
  it("an id that two sandboxes have is nobody's; one that a sandbox has is not a deleted one's", () => {
    deleted({ backupId: id, owner: 'bob@x' })
    expect(sourceOf(id)).toMatchObject({ owner: 'ann@x', live: true })
    fs.cpSync(dirOf('p9m-shop', 'ann@x'), dirOf('p9m-copy', 'bob@x'), { recursive: true })
    refused('NOT_FOUND', () => claim(ann, { backupId: id, entryId: snap(1) }))
  })
  it('a damaged backup.json of another does not matter', () => {
    make('p9m-other', 'bob@x', snap(2))
    fs.writeFileSync(path.join(dirOf('p9m-other', 'bob@x'), 'backup.json'), '{')
    expect(claim(ann, { backupId: id, entryId: snap(1) }).name).toBe('p9m-shop')
  })

  describe('by the admin', () => {
    const from = () => ({ backupId: id, entryId: snap(1) })
    it('in place: no permission needed', () => {
      expect(claim(adminToken, from(), 'restore_in_place').owner).toBe('ann@x')
    })
    it("as new: with the owner's permission, which is used up, and a record", () => {
      let err: unknown
      try { claim(adminSession, from()) } catch (e) { err = e }
      expect(err).toMatchObject({ code: 'CONSENT_REQUIRED', url: expect.stringContaining('/sandboxes/p9m-shop/copy-consent') })
      grantCopyConsent('p9m-shop', 'ann@x')
      expect(claim(adminSession, from()).name).toBe('p9m-shop')
      expect(copyConsent('p9m-shop')).toBeNull()
      expect(copyHistory('p9m-shop')).toMatchObject([{ by: 'admin', via: 'consent', what: expect.stringContaining('backup') }])
      refused('CONSENT_REQUIRED', () => claim(adminSession, from()))
    })
    it('what needs none, or is refused, does not use it up', () => {
      grantCopyConsent('p9m-shop', 'ann@x')
      refused('NOT_FOUND', () => claim(adminSession, { backupId: id, entryId: snap(2) }))
      claim(adminSession, from(), 'restore_in_place')
      claim(ann, from())
      refused('NOT_FOUND', () => claim(bob, from()))
      expect(copyConsent('p9m-shop')).not.toBeNull()
    })
    it('own: a record', () => {
      const own = make('p9m-own', 'admin', snap(3))
      claim(adminSession, { backupId: own, entryId: snap(3) })
      expect(copyHistory('p9m-own')).toMatchObject([{ by: 'admin', via: 'own' }])
    })
    it("another's deleted one: never, whatever the owner of one with its name now allows", () => {
      deleted({ owner: 'bob@x' })
      grantCopyConsent('p9m-shop', 'ann@x')
      refused('NOT_ALLOWED', () => claim(adminSession, { backupId: 'old', entryId: snap(9) }))
      expect(copyConsent('p9m-shop')).not.toBeNull()
    })
    it('an own deleted one', () => {
      deleted({ owner: 'admin' })
      expect(claim(adminSession, { backupId: 'old', entryId: snap(9) }).live).toBe(false)
    })
  })
})
