import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-exec-backup-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('BACKUP_UPKEEP_FILE', path.join(root, 'backup-upkeep.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const scheduler = vi.hoisted(() => {
  const asked = new Map<string, 'backup' | 'restore'>()
  return {
    asked,
    backUpNow: vi.fn((name: string) => { if (asked.has(name)) return 'already'; asked.set(name, 'backup'); return 'queued' }),
    queueRestore: vi.fn((name: string) => { if (asked.has(name)) return 'already'; asked.set(name, 'restore'); return 'queued' }),
    backupsLeftOff: () => false,
    askedOf: vi.fn((name: string) => asked.get(name) ?? null),
  }
})
vi.mock('../../../services/backup/scheduler', () => scheduler)
const run = vi.hoisted(() => ({ jobOf: vi.fn<(name: string) => 'ahead' | 'stopped' | 'restore' | null>() }))
vi.mock('../../../services/backup/run', () => run)
vi.mock('../../../services/backup/restore', () => ({ restoreInPlace: vi.fn(async () => {}), restoreAsNew: vi.fn(async () => 'p9m-new') }))

const { createInProcessExecutor } = await import('../../../services/executor/inProcess')
const { RefusedError } = await import('../../../services/backup/access')
const { newBackupState } = await import('../../../services/backup/state')
const { recordDeleted } = await import('../../../services/backup/stateWrite')
const { updateBackupState, writeBackupState } = await import('../../../services/backup/stateWrite')
const { failHold, holdSandbox } = await import('../../../services/holdWrite')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
type Principal = import('../../../services/principal').Principal

const ex = createInProcessExecutor()
const ANN = 'ann@x'
const annSession: Principal = { sub: ANN, role: 'user', via: 'session' }
const annToken: Principal = { sub: ANN, role: 'user', via: 'token', tokenId: 't1' }
const admin: Principal = { sub: 'admin', role: 'admin', via: 'session' }
const system = { sub: 'system', role: 'system', via: 'system', task: 'backup' } as const
const STORAGE = 'rest:https://backup-user:s3cret-pass@store.example.net:8000/p9m'
const entry = (n: number) => ({ id: String(n).padStart(64, '0'), at: `2026-12-0${n}T03:04:00.000Z`, stoppedMs: 70_000 })

function make(name: string, owner = ANN): void {
  const dir = path.join(root, 'sandboxes', owner, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${JSON.stringify(owner)}\n`)
  forgetSandboxDir()
  writeBackupState(name, { ...newBackupState({ cron: '0 3 * * *', timeZone: 'UTC' }, new Date('2026-12-01T00:00:00Z')), backups: [entry(8)] })
}

beforeEach(() => {
  vi.stubEnv('BACKUP_REPOSITORY', STORAGE)
  vi.stubEnv('BACKUP_PASSWORD', 'hunter2-password')
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'backups-deleted.json'), { force: true })
  forgetSandboxDir()
  scheduler.asked.clear()
  run.jobOf.mockReset().mockReturnValue(null)
  make('p9m-shop')
  make('p9m-boss', 'admin')
})

describe('the backup settings', () => {
  it('the web learns that they are on and how long deleted ones are kept: not the password, nor where the storage is', async () => {
    const answers = [await ex.call(admin, 'backup.config', {}), await ex.call(system, 'backup.config', {})]
    expect(answers).toEqual([{ keepDeletedMs: 30 * 24 * 3600_000 }, { keepDeletedMs: 30 * 24 * 3600_000 }])
  })
  it('off on the server: null, and every other op refuses with OFF', async () => {
    vi.stubEnv('BACKUP_PASSWORD', '')
    expect(await ex.call(admin, 'backup.config', {})).toBeNull()
    await expect(ex.call(admin, 'backup.view', { name: 'p9m-shop' })).rejects.toMatchObject({ code: 'OFF' })
    await expect(ex.call(annSession, 'backup.run', { name: 'p9m-shop' })).rejects.toMatchObject({ code: 'OFF' })
  })
})

describe('who asks is the caller', () => {
  it('a token sees, and may not back up (RefusedError); nothing is queued', async () => {
    expect((await ex.call(annToken, 'backup.view', { name: 'p9m-shop' })).enabled).toBe(true)
    const err = await ex.call(annToken, 'backup.run', { name: 'p9m-shop' }).catch(e => e)
    expect(err).toBeInstanceOf(RefusedError)
    expect(err.code).toBe('NOT_ALLOWED')
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
  })
  it('Purgatorium itself asks for nothing; the Backups page is for a browser session', async () => {
    await expect(ex.call(system, 'backup.run', { name: 'p9m-shop' })).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    await expect(ex.call(annToken, 'backup.page', {})).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    await expect(ex.call(annToken, 'backup.run', { name: 'p9m-shop', own: true })).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
  })
  it('on the page the admin has only its own; through the API it turns off anyone\'s', async () => {
    await expect(ex.call(admin, 'backup.setSchedule', { name: 'p9m-shop', schedule: null, own: true })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await ex.call(admin, 'backup.setSchedule', { name: 'p9m-shop', schedule: null })).toEqual({ cron: '0 3 * * *', timeZone: 'UTC' })
    expect((await ex.call(admin, 'backup.page', {})).sandboxes.map(s => s.name)).toEqual(['p9m-boss'])
  })
  it('the owner on the page: on, back up now, restore; each answers what was done', async () => {
    expect(await ex.call(annSession, 'backup.setSchedule', { name: 'p9m-shop', schedule: { cron: '30  4 * * 1', timeZone: 'Europe/Budapest' }, own: true }))
      .toEqual({ cron: '30 4 * * 1', timeZone: 'Europe/Budapest' })
    await ex.call(annSession, 'backup.run', { name: 'p9m-shop', own: true })
    expect(scheduler.asked.get('p9m-shop')).toBe('backup')
    await expect(ex.call(annSession, 'backup.restore', { of: { sandbox: 'p9m-shop' }, entryId: entry(8).id, way: { how: 'restore_in_place', typed: 'shop' }, own: true }))
      .rejects.toMatchObject({ code: 'BUSY' })
  })
  it('the overview is the admin\'s only', async () => {
    await expect(ex.call(annSession, 'backup.overview', {})).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    // Nor for an admin's token of one sandbox, or of what it made
    for (const limited of [{ sandbox: 'p9m-a' }, { creator: ['p9m-a'] }]) {
      await expect(ex.call({ sub: 'boss@x.test', role: 'admin', via: 'token', tokenId: 't9', ...limited }, 'backup.overview', {})).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    }
    expect(await ex.call(admin, 'backup.overview', {})).toMatchObject({ deleted: [], problem: null })
  })
})

describe('where the storage is stays the admin\'s', () => {
  const failed = `Fatal: unable to open repository at ${STORAGE}: dial tcp 10.1.2.3:8000: connection refused`
  beforeEach(() => updateBackupState('p9m-shop', s => ({ ...s, last: { at: '2026-12-09T03:00:00.000Z', result: 'failed', message: failed } })))
  it('the brief: the admin reads restic as it is, the owner without the address', async () => {
    expect((await ex.call(admin, 'backup.brief', { name: 'p9m-shop' })).problem).toContain('store.example.net')
    // An admin's token that reaches it (their desktop app opened it) reads it as its owner does
    const limited = { sub: 'boss@x.test', role: 'admin' as const, via: 'token' as const, tokenId: 't9', creator: ['p9m-shop'] }
    for (const who of [annSession, limited]) {
      const own = (await ex.call(who, 'backup.brief', { name: 'p9m-shop' })).problem!
      expect(own).toContain('connection refused')
      expect(own).not.toMatch(/store\.example|10\.1\.2\.3|s3cret/)
    }
  })
  it('the page: without it for everyone, also in a failed restore and a deleted one\'s', async () => {
    holdSandbox('p9m-shop', 'restore', false)
    failHold('p9m-shop', failed)
    recordDeleted({ backupId: 'gone-id', name: 'p9m-old', owner: ANN, runtime: '', deletedAt: '2026-12-01T00:00:00.000Z', backups: [entry(7)], lastRestore: { at: '2026-12-02T00:00:00.000Z', result: 'failed', message: failed } })
    const page = await ex.call(annSession, 'backup.page', {})
    expect(page.sandboxes).toMatchObject([{ name: 'p9m-shop', failed: true, free: true, beingMade: [] }])
    expect(page.deleted).toMatchObject([{ name: 'p9m-old', backupId: 'gone-id' }])
    expect(JSON.stringify(page)).toContain('connection refused')
    expect(JSON.stringify(page)).not.toMatch(/store\.example|10\.1\.2\.3|s3cret|hunter2/)
  })
  it('one that cannot be told at all (its jobs neither) is damaged; the others go on', async () => {
    make('p9m-zed')
    run.jobOf.mockImplementation(n => { if (n === 'p9m-zed') throw new Error('no answer'); return null })
    expect((await ex.call(annSession, 'backup.page', {})).sandboxes).toMatchObject([{ name: 'p9m-shop', doing: null }, { name: 'p9m-zed', damaged: true }])
  })
  it('one whose notes are damaged is shown as such; the others go on', async () => {
    make('p9m-zed')
    fs.writeFileSync(path.join(root, 'sandboxes', ANN, 'p9m-zed', 'backup.json'), '{nope')
    expect((await ex.call(annSession, 'backup.page', {})).sandboxes).toMatchObject([{ name: 'p9m-shop', doing: null }, { name: 'p9m-zed', damaged: true }])
  })
})

