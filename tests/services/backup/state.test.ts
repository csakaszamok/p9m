import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-state-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

import { backupState, newBackupState, deletedSandboxes } from '../../../services/backup/state'
import { recordDeleted, forgetDeleted } from '../../../services/backup/stateWrite'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import { forgetSandboxDir } from '../../../services/sandboxPaths'

const NAME = 'p9m-shop'
const dir = path.join(root, 'sandboxes', 'a@b.c', NAME)
const file = path.join(dir, 'backup.json')
const deletedFile = path.join(root, 'backups-deleted.json')
const DAILY = { cron: '0 3 * * *', timeZone: 'Europe/Budapest' }

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  forgetSandboxDir()
})

describe('backup.json', () => {
  it('is not there until backups are turned on', () => {
    expect(backupState(NAME)).toBeNull()
    expect(backupState('p9m-none')).toBeNull()
    expect(() => updateBackupState(NAME, s => s)).toThrow('never turned on for p9m-shop')
    expect(() => writeBackupState('p9m-none', newBackupState(DAILY))).toThrow('Sandbox not found: p9m-none')
  })
  it('a new one: on, without backups, with an id that is random and not the name', () => {
    const a = newBackupState(DAILY, new Date('2026-12-09T10:00:00Z')), b = newBackupState(DAILY)
    expect(a).toEqual({ backupId: expect.stringMatching(/^[0-9a-f-]{36}$/), enabled: true, enabledAt: '2026-12-09T10:00:00.000Z', schedule: DAILY, backups: [] })
    expect(a.backupId).not.toBe(b.backupId)
  })
  it('is written and changed whole, next to the compose file', () => {
    const s = newBackupState(DAILY)
    writeBackupState(NAME, s)
    expect(backupState(NAME)).toEqual(s)
    const changed = updateBackupState(NAME, st => ({ ...st, enabled: false, backups: [{ id: 'x', at: '2026-12-09T03:00:00.000Z', stoppedMs: 1 }] }))
    expect(changed.enabled).toBe(false)
    expect(backupState(NAME)).toEqual(changed)
    expect(fs.readdirSync(dir)).toEqual(['backup.json'])
  })
  // Otherwise the next one to turn backups on, or a full disk, would lose the list of the backups
  it('one that is there is not replaced by another', () => {
    const s = newBackupState(DAILY)
    writeBackupState(NAME, s)
    expect(() => writeBackupState(NAME, newBackupState(DAILY))).toThrow('already')
    expect(backupState(NAME)).toEqual(s)
  })
  it('a change that throws leaves it as it was', () => {
    const s = newBackupState(DAILY)
    writeBackupState(NAME, s)
    expect(() => updateBackupState(NAME, () => { throw new Error('no') })).toThrow('no')
    expect(backupState(NAME)).toEqual(s)
  })
  it.each(['', '{"backupId":', 'null', '[]', '{}', JSON.stringify({ ...newBackupState(DAILY), backups: {} }),
    JSON.stringify({ ...newBackupState(DAILY), backups: [{ at: 'x' }] }), JSON.stringify({ ...newBackupState(DAILY), schedule: null }),
    JSON.stringify({ ...newBackupState(DAILY), unwanted: 'x' }), JSON.stringify({ ...newBackupState(DAILY), unwanted: [1] }),
  ])('a damaged one is an error, and stays as it is: %j', text => {
    fs.writeFileSync(file, text)
    expect(() => backupState(NAME)).toThrow(/p9m-shop.*backup\.json/)
    expect(() => updateBackupState(NAME, s => s)).toThrow('backup.json')
    expect(() => writeBackupState(NAME, newBackupState(DAILY))).toThrow('backup.json')
    expect(fs.readFileSync(file, 'utf8')).toBe(text)
  })
  it('a folder in its place is an error too', () => {
    fs.mkdirSync(file)
    expect(() => backupState(NAME)).toThrow('backup.json')
  })
})

describe('the record of deleted sandboxes', () => {
  const d = (backupId: string) => ({ backupId, name: NAME, owner: 'a@b.c', runtime: 'sysbox', deletedAt: '2026-12-09T10:00:00.000Z', backups: [{ id: 'x', at: '2026-12-09T03:00:00.000Z', stoppedMs: null }] })
  it('keeps each by its backup id: two of one name are two', () => {
    expect(deletedSandboxes()).toEqual([])
    recordDeleted(d('one'))
    recordDeleted(d('two'))
    recordDeleted({ ...d('one'), owner: 'again' })
    expect(deletedSandboxes()).toEqual([d('two'), { ...d('one'), owner: 'again' }])
    forgetDeleted('two')
    expect(deletedSandboxes().map(x => x.backupId)).toEqual(['one'])
    forgetDeleted('none')
    expect(deletedSandboxes()).toHaveLength(1)
  })
  it('a damaged one is an error, and stays as it is', () => {
    for (const text of ['', 'null', '{}', '[{}]']) {
      fs.writeFileSync(deletedFile, text)
      expect(() => deletedSandboxes(), text).toThrow('backups-deleted.json')
      expect(() => recordDeleted(d('one')), text).toThrow('backups-deleted.json')
      expect(() => forgetDeleted('one'), text).toThrow('backups-deleted.json')
      expect(fs.readFileSync(deletedFile, 'utf8')).toBe(text)
    }
  })
})
