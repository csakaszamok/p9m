import fs from 'fs'
import os from 'os'
import path from 'path'
import { resetJobsForTests } from '../../../services/backup/restoreJobs'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backups-api-'))
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('BACKUP_UPKEEP_FILE', path.join(root, 'backup-upkeep.json'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// Back up now and restores only queue here; what is asked for counts as under way, as in the scheduler
const scheduler = vi.hoisted(() => {
  const asked = new Map<string, 'backup' | 'restore'>()
  return {
    asked,
    backUpNow: vi.fn((name: string) => { if (asked.has(name)) return 'already'; asked.set(name, 'backup'); return 'queued' }),
    queueRestore: vi.fn((name: string, _job: () => Promise<unknown>) => { if (asked.has(name)) return 'already'; asked.set(name, 'restore'); return 'queued' }),
    backupsLeftOff: () => false,
    askedOf: vi.fn((name: string) => asked.get(name) ?? null),
  }
})
vi.mock('../../../services/backup/scheduler', () => scheduler)
const run = vi.hoisted(() => ({ jobOf: vi.fn<(name: string) => 'ahead' | 'stopped' | 'restore' | null>() }))
vi.mock('../../../services/backup/run', () => run)
vi.mock('../../../services/backup/restore', () => ({ restoreInPlace: vi.fn(async () => {}), runRestoreAsNew: vi.fn(async () => {}) }))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_ann' ? { owner: 'ann@x', sandbox: null }
    : t === 'p9m_shop' ? { owner: 'ann@x', sandbox: 'p9m-shop' } : null),
}))
const rows = vi.hoisted(() => ({ names: [] as Array<{ name: string; owner: string }> }))
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    listSandboxes: vi.fn(async (_caller: unknown, only: (s: { name: string; owner: string }) => boolean = () => true) =>
      rows.names.map(s => ({ ...s, status: 'exited', template: 't', container_id: 'c', created_at: '', tunnel_urls: [] })).filter(only)),
  },
}))
// The name the server draws for a restore as new
const drawn = vi.hoisted(() => ({ name: vi.fn<() => string | null>() }))
vi.mock('../../../services/sandboxNames', async importActual => ({ ...await importActual<typeof import('../../../services/sandboxNames')>(), freeRawName: () => drawn.name() }))
vi.mock('../../../services/summary', () => ({ summaryFor: vi.fn(async () => ({ total: 0 })) }))

const { createSession } = await import('../../../services/session')
const { SESSION_COOKIE } = await import('../../../services/cookies')
const { backupState, newBackupState, STATE_FILE } = await import('../../../services/backup/state')
const { recordDeleted } = await import('../../../services/backup/stateWrite')
const { updateBackupState, writeBackupState } = await import('../../../services/backup/stateWrite')
const { changeHold, failHold, holdSandbox } = await import('../../../services/holdWrite')
const { grantCopyConsent } = await import('../../../services/executor/copies')
const { measureStorage, noteUpkeep } = await import('../../../services/backup/upkeep')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { default: get } = await import('../../../routes/sandboxes/[name]/backups/GET')
const { default: put } = await import('../../../routes/sandboxes/[name]/backups/PUT')
const { default: post } = await import('../../../routes/sandboxes/[name]/backups/POST')
const { default: restore } = await import('../../../routes/sandboxes/[name]/backups/[id]/restore/POST')
const { default: list } = await import('../../../routes/sandboxes/GET')
const { default: summary } = await import('../../../routes/sandboxes/summary/GET')
type BackupState = import('../../../services/backup/state').BackupState

const ANN = 'ann@x', BOB = 'bob@x'
const snap = (n: number) => String(n).padStart(64, '0')
const entry = (n: number) => ({ id: snap(n), at: `2026-12-0${n}T03:04:00.000Z`, stoppedMs: 70_000 })
const STORAGE = 's3:https://s3.storage.io/corp-bucket'

function make(name: string, owner = ANN, state: Partial<BackupState> | null = {}): void {
  const dir = path.join(root, 'sandboxes', owner, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${JSON.stringify(owner)}\n`)
  forgetSandboxDir()
  if (state) writeBackupState(name, { ...newBackupState({ cron: '0 3 * * *', timeZone: 'Europe/Budapest' }, new Date('2026-12-01T00:00:00Z')), backups: [entry(8), entry(7)], ...state })
}

const ADMIN = { authorization: 'Bearer admin-secret' }
const ADMIN_SESSION = { cookie: `${SESSION_COOKIE}=${createSession('admin', 'admin')}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' }
const ANN_TOKEN = { authorization: 'Bearer p9m_ann' }
const SHOP_TOKEN = { authorization: 'Bearer p9m_shop' }
const ANN_SESSION = { cookie: `${SESSION_COOKIE}=${createSession(ANN, 'user')}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' }

const url = (name: string, rest = '') => `http://p9m.lvh.me/sandboxes/${name}/backups${rest}`
const call = (handler: (r: Request) => Promise<Response>, method: string, u: string, headers: Record<string, string>, body?: unknown) =>
  handler(new Request(u, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }))
const read = (name: string, h: Record<string, string> = ADMIN) => call(get, 'GET', url(name), h)
const change = (name: string, body: unknown, h: Record<string, string> = ADMIN) => call(put, 'PUT', url(name), h, body)
const now = (name: string, h: Record<string, string> = ADMIN) => call(post, 'POST', url(name), h, {})
const restoreOf = (name: string, id: string, body: unknown, h: Record<string, string> = ADMIN) => call(restore, 'POST', url(name, `/${id}/restore`), h, body)
const answer = async (res: Response) => [res.status, await res.json()]

beforeEach(() => {
  resetJobsForTests()
  vi.stubEnv('BACKUP_REPOSITORY', STORAGE)
  vi.stubEnv('BACKUP_PASSWORD', 'hunter2')
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true })
  forgetSandboxDir()
  scheduler.asked.clear()
  scheduler.backUpNow.mockClear()
  scheduler.queueRestore.mockClear()
  run.jobOf.mockReset().mockReturnValue(null)
  make('p9m-shop', ANN)
  make('p9m-bobs', BOB)
  make('p9m-mine', 'admin', null)
  rows.names = [{ name: 'p9m-shop', owner: ANN }, { name: 'p9m-bobs', owner: BOB }, { name: 'p9m-mine', owner: 'admin' }]
})
afterEach(() => { vi.restoreAllMocks() })

describe('GET /sandboxes/:name/backups', () => {
  it('the admin reads anyone\'s: the state, the schedule, the list, and what it may do', async () => {
    const res = await read('p9m-shop')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      enabled: true, last_success: entry(8).at, problem: null, doing: null,
      schedule: { cron: '0 3 * * *', time_zone: 'Europe/Budapest', text: 'Every day at 03:00' },
      backups: [{ id: snap(8), at: entry(8).at, stopped_ms: 70_000 }, { id: snap(7), at: entry(7).at }],
      // Another's: not turned on or changed by the admin
      can: { enable: false, disable: true, back_up_now: true, restore_in_place: true, restore_as_new: true },
    })
    expect((await (await read('p9m-mine')).json())).toMatchObject({ enabled: false, schedule: null, backups: [], can: { enable: true, disable: false, back_up_now: false } })
  })
  it("the sizes: each backup's data and what it added to the storage, and about what the sandbox's take there", async () => {
    expect(await (await read('p9m-shop')).json()).toMatchObject({ stored: null, backups: [{ size: null, added: null }, { size: null, added: null }] })
    updateBackupState('p9m-shop', s => ({ ...s, backups: [{ ...entry(8), size: 4_800_000_000, added: 35_000_000 }, entry(7), { ...entry(6), size: 4_700_000_000, added: 1_100_000_000 }] }))
    expect(await (await read('p9m-shop', SHOP_TOKEN)).json()).toMatchObject({
      stored: 1_135_000_000,
      backups: [{ id: snap(8), size: 4_800_000_000, added: 35_000_000 }, { id: snap(7), size: null, added: null }, { id: snap(6), size: 4_700_000_000, added: 1_100_000_000 }],
    })
  })

  it("one brought back from another server's backups: said, and nothing that would make a backup of it", async () => {
    make('p9m-mine', 'admin', { enabled: false, foreign: { enabled: true } })
    const body = await (await read('p9m-mine')).json()
    expect(body.notes).toContain('Its backups stay off until the administrator confirms, with restore-backups, that the old server it was brought back from is gone')
    expect(body.can).toEqual({ enable: false, disable: false, back_up_now: false, restore_in_place: false, restore_as_new: true })
    expect(await answer(await change('p9m-mine', { enabled: true, cron: '0 3 * * *', time_zone: 'UTC' }))).toEqual([403, { error: expect.stringMatching(/restore-backups/) }])
  })
  it('a qemu sandbox: said, nothing that would make a backup, and enable, back up now and restore in place answer 403', async () => {
    make('p9m-vm', 'admin', null)
    const compose = path.join(root, 'sandboxes', 'admin', 'p9m-vm', 'docker-compose.yml')
    fs.writeFileSync(compose, fs.readFileSync(compose, 'utf8').replace('p9m.owner:', 'p9m.runtime: qemu\n      p9m.owner:'))
    rows.names.push({ name: 'p9m-vm', owner: 'admin' })
    const body = await (await read('p9m-vm')).json()
    expect(body.notes).toContain('Backups of qemu sandboxes are not available yet')
    expect(body.can).toMatchObject({ enable: false, back_up_now: false, restore_in_place: false })
    const refused = [403, { error: 'Backups of qemu sandboxes are not available yet' }]
    expect(await answer(await change('p9m-vm', { enabled: true, cron: '0 3 * * *', time_zone: 'UTC' }))).toEqual(refused)
    // Even one that somehow has a state and a backup
    writeBackupState('p9m-vm', { ...newBackupState({ cron: '0 3 * * *', timeZone: 'UTC' }, new Date('2026-12-01T00:00:00Z')), backups: [entry(8)] })
    expect(await answer(await now('p9m-vm'))).toEqual(refused)
    expect(await answer(await restoreOf('p9m-vm', snap(8), { in_place: true }))).toEqual(refused)
    expect((await (await read('p9m-vm')).json()).can).toMatchObject({ enable: false, back_up_now: false, restore_in_place: false })
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
    // The sandbox list says it too, without a warning
    const brief = (await (await list(new Request('http://p9m.lvh.me/sandboxes', { headers: ADMIN }))).json()).find((s: { name: string }) => s.name === 'p9m-vm').backup
    expect(brief).toMatchObject({ problem: null, note: 'Backups of qemu sandboxes are not available yet' })
  })
  it('a token reads its own sandbox\'s, may do nothing with it, and another\'s looks exactly like a missing one', async () => {
    for (const h of [SHOP_TOKEN, ANN_TOKEN]) {
      const res = await read('p9m-shop', h)
      expect(res.status).toBe(200)
      expect((await res.json()).can).toEqual({ enable: false, disable: false, back_up_now: false, restore_in_place: false, restore_as_new: false })
      expect(await answer(await read('p9m-bobs', h))).toEqual(await answer(await read('p9m-nope', h)))
      expect((await read('p9m-bobs', h)).status).toBe(404)
    }
  })

  it('a user\'s browser session reaches no API', async () => {
    expect((await read('p9m-shop', ANN_SESSION)).status).toBe(401)
    expect((await change('p9m-shop', { enabled: false }, ANN_SESSION)).status).toBe(401)
  })

  it('where the storage is reaches the admin, never a token', async () => {
    updateBackupState('p9m-shop', s => ({ ...s, last: { at: '2026-12-08T03:04:00.000Z', result: 'failed', message: `Fatal: unable to open ${STORAGE}/config` },
      lastRestore: { at: '2026-12-08T04:00:00.000Z', result: 'failed', message: 'no answer from s3.storage.io' } }))
    holdSandbox('p9m-shop', 'backup', true)
    changeHold('p9m-shop', 'restore', snap(8))
    failHold('p9m-shop', 'reading 10.0.0.7:9000 failed')
    const admin = JSON.stringify(await (await read('p9m-shop')).json())
    for (const s of ['s3.storage.io', '10.0.0.7']) expect(admin).toContain(s)
    for (const h of [SHOP_TOKEN, ANN_TOKEN]) {
      const body = await (await read('p9m-shop', h)).json()
      const all = JSON.stringify(body)
      for (const s of ['s3.storage.io', 'corp-bucket', '10.0.0.7', 'hunter2']) expect(all).not.toContain(s)
      expect(body.last.message).toContain('…')
      expect(body.problem).toMatch(/^Its last restore did not finish: reading …/)
    }
  })

  it('times as ISO in the words, for the panel to show in the browser\'s time zone; the words are the page\'s', async () => {
    updateBackupState('p9m-shop', s => ({ ...s, last: { at: '2026-12-08T03:05:10.000Z', result: 'ok' } }))
    const body = await (await read('p9m-shop')).json()
    expect(body.last.text).toBe('2026-12-08T03:05:10.000Z, stopped for 1 min 10 s')
  })
})

describe('PUT /sandboxes/:name/backups', () => {
  it('the admin turns on an own sandbox\'s backups, and is not held to BACKUP_MIN_INTERVAL there', async () => {
    const res = await change('p9m-mine', { enabled: true, cron: '0 * * * *', time_zone: 'Europe/Budapest' })
    expect(res.status).toBe(200)
    expect((await res.json()).schedule).toMatchObject({ cron: '0 * * * *', time_zone: 'Europe/Budapest' })
    expect(backupState('p9m-mine')).toMatchObject({ enabled: true, schedule: { cron: '0 * * * *', timeZone: 'Europe/Budapest' } })
  })

  it('the admin\'s session too, but not across sites', async () => {
    expect((await change('p9m-mine', { enabled: true, cron: '0 4 * * *', time_zone: 'UTC' }, ADMIN_SESSION)).status).toBe(200)
    expect((await change('p9m-mine', { enabled: false }, { ...ADMIN_SESSION, origin: 'https://evil.example' })).status).toBe(403)
    expect(backupState('p9m-mine')?.enabled).toBe(true)
  })

  it('403 on a user\'s, which stays as it was; but the admin may turn a user\'s off, and the backups stay', async () => {
    updateBackupState('p9m-shop', s => ({ ...s, enabled: false }))
    const before = fs.readFileSync(path.join(root, 'sandboxes', ANN, 'p9m-shop', STATE_FILE), 'utf8')
    expect((await change('p9m-shop', { enabled: true, cron: '0 4 * * *', time_zone: 'UTC' })).status).toBe(403)
    expect(fs.readFileSync(path.join(root, 'sandboxes', ANN, 'p9m-shop', STATE_FILE), 'utf8')).toBe(before)
    updateBackupState('p9m-shop', s => ({ ...s, enabled: true }))
    expect((await change('p9m-shop', { enabled: false })).status).toBe(200)
    expect(backupState('p9m-shop')).toMatchObject({ enabled: false, backups: [{ id: snap(8) }, { id: snap(7) }] })
  })

  it('a token: 403 on its own, 404 on another\'s; nothing changes', async () => {
    for (const h of [SHOP_TOKEN, ANN_TOKEN]) {
      expect((await change('p9m-shop', { enabled: false }, h)).status).toBe(403)
      expect((await change('p9m-bobs', { enabled: false }, h)).status).toBe(h === SHOP_TOKEN ? 403 : 404)
    }
    expect(backupState('p9m-shop')?.enabled).toBe(true)
    expect(backupState('p9m-bobs')?.enabled).toBe(true)
  })

  it('a bad cron: 400 with what is wrong with it', async () => {
    const [status, body] = await answer(await change('p9m-mine', { enabled: true, cron: '0 3 * *', time_zone: 'UTC' }))
    expect([status, body.error]).toEqual([400, 'A schedule is five fields: minute hour day month weekday'])
    expect(backupState('p9m-mine')).toBeNull()
  })

  it('each field is checked; enabled: false alone needs no schedule', async () => {
    const bad: unknown[] = [
      'not json', [], {}, { enabled: 'yes' }, { enabled: true }, { enabled: true, cron: '0 3 * * *' },
      { enabled: true, cron: 3, time_zone: 'UTC' }, { enabled: true, cron: `0 3 * * *${' '.repeat(100)}`, time_zone: 'UTC' },
      { enabled: true, cron: '0 3 * * *', time_zone: 'Mars/Olympus' }, { enabled: true, cron: '0 3 * * *', time_zone: '+01:00' },
      { enabled: true, cron: '0 3 * * *', time_zone: `Europe/${'x'.repeat(100)}` },
    ]
    for (const body of bad) expect((await change('p9m-mine', body)).status, JSON.stringify(body)).toBe(400)
    expect(backupState('p9m-mine')).toBeNull()
    const [, unknown] = await answer(await change('p9m-mine', { enabled: true, cron: '0 3 * * *', time_zone: 'Mars/Olympus' }))
    expect(unknown.error).toBe('Unknown time zone: Mars/Olympus')
    expect((await change('p9m-shop', { enabled: false })).status).toBe(200)
  })
})

describe('POST /sandboxes/:name/backups (back up now)', () => {
  it('the admin, on anyone\'s: 202, and while that waits 409', async () => {
    expect((await now('p9m-shop')).status).toBe(202)
    expect((await now('p9m-shop')).status).toBe(409)
    expect(scheduler.backUpNow).toHaveBeenCalledTimes(1)
  })

  it('a token: 403, and nothing is queued', async () => {
    for (const h of [SHOP_TOKEN, ANN_TOKEN]) expect((await now('p9m-shop', h)).status).toBe(403)
    expect((await now('p9m-bobs', ANN_TOKEN)).status).toBe(404)
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
  })

  it('backups never turned on: 400', async () => {
    expect(await answer(await now('p9m-mine'))).toEqual([400, { error: 'Turn its backups on first' }])
  })
})

describe('POST /sandboxes/:name/backups/:id/restore', () => {
  it('in place, by the admin: the name typed has to be its own', async () => {
    expect((await restoreOf('p9m-shop', snap(7), { in_place: true, confirm: 'nope' })).status).toBe(400)
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
    expect(await answer(await restoreOf('p9m-shop', snap(7), { in_place: true, confirm: 'shop' }))).toEqual([202, { name: 'p9m-shop' }])
    expect((await restoreOf('p9m-shop', snap(7), { in_place: true })).status).toBe(409)
  })

  it('as a new sandbox: the admin\'s own at once; a user\'s only with the owner\'s permission, as a copy', async () => {
    make('p9m-mine', 'admin', { backups: [entry(5)] })
    drawn.name.mockReturnValue('mine2')
    expect(await answer(await restoreOf('p9m-mine', snap(5), { as_new: true }))).toEqual([202, { name: 'p9m-mine2' }])
    drawn.name.mockReturnValue('shop2')
    const [status, body] = await answer(await restoreOf('p9m-shop', snap(7), { as_new: true }))
    expect(status).toBe(403)
    expect(body).toMatchObject({ error: 'consent_required', url: 'http://p9m.lvh.me/sandboxes/p9m-shop/copy-consent' })
    expect(scheduler.queueRestore).toHaveBeenCalledTimes(1)
    grantCopyConsent('p9m-shop', ANN)
    expect((await restoreOf('p9m-shop', snap(7), { as_new: true })).status).toBe(202)
  })

  it('a name for the new one is refused with a sentence that says so, and nothing is made', async () => {
    for (const body of [{ as: 'shop2' }, { as: '' }, { as: null }, { as_new: true, as: 'x' }, { as_new: true, name: 'x' }, { in_place: true, as: 'x' }]) {
      const [status, said] = await answer(await restoreOf('p9m-shop', snap(7), body))
      expect([status, said.error], JSON.stringify(body)).toEqual([400, 'no name can be given: the server names the new sandbox, so send { "as_new": true }; the answer has its name'])
    }
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })

  it('the audit log: a restore as a new sandbox names the one made', async () => {
    const { tempAuditLog } = await import('../../helpers/auditLog')
    const log = tempAuditLog()
    try {
      make('p9m-mine', 'admin', { backups: [entry(5)] })
      drawn.name.mockReturnValue('mine2')
      await restoreOf('p9m-mine', snap(5), { as_new: true })
      drawn.name.mockReturnValue('shop2')
      await restoreOf('p9m-shop', snap(7), { as_new: true })
      await restoreOf('p9m-shop', snap(7), { as: 'shop2' })
      const evs = await log.events()
      expect(evs.map(e => [e.action, e.outcome, e.detail])).toEqual([
        ['backup.restore', 'ok', { backup_id: snap(5), how: 'restore_as_new', as: 'p9m-mine2' }],
        ['backup.restore', 'denied', { backup_id: snap(7), how: 'restore_as_new' }],
        ['backup.restore', 'failed', { backup_id: snap(7) }],
      ])
    } finally { log.close() }
  })

  it('a token: 403 on its own, 404 on another\'s', async () => {
    for (const h of [SHOP_TOKEN, ANN_TOKEN]) {
      expect((await restoreOf('p9m-shop', snap(7), { in_place: true }, h)).status).toBe(403)
      expect((await restoreOf('p9m-shop', snap(7), { as_new: true }, h)).status).toBe(403)
    }
    expect((await restoreOf('p9m-bobs', snap(7), { as_new: true }, ANN_TOKEN)).status).toBe(404)
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })

  it('a backup it does not have: 404; a body that says neither how: 400', async () => {
    expect((await restoreOf('p9m-shop', snap(3), { in_place: true })).status).toBe(404)
    for (const body of [{}, { as_new: true, in_place: true }, { as_new: 'yes' }, { as_new: false }, { in_place: 'yes' }, 'x']) expect((await restoreOf('p9m-shop', snap(7), body)).status, JSON.stringify(body)).toBe(400)
    expect(scheduler.queueRestore).not.toHaveBeenCalled()
  })
})

describe('the sandbox list\'s backup field', () => {
  const backups = async (h: Record<string, string> = ADMIN) => Object.fromEntries((await (await list(new Request('http://p9m.lvh.me/sandboxes', { headers: h }))).json()).map((s: { name: string; backup: unknown }) => [s.name, s.backup]))

  it('on or off, the last success, a problem: ⚠ for failed and missed', async () => {
    updateBackupState('p9m-shop', s => ({ ...s, last: { at: '2026-12-09T03:04:00.000Z', result: 'failed', message: 'no space left' } }))
    updateBackupState('p9m-bobs', s => ({ ...s, last: { at: '2026-12-09T04:30:00.000Z', result: 'missed', message: 'the upload ahead was not done' } }))
    expect(await backups()).toEqual({
      'p9m-shop': { enabled: true, last_success: entry(8).at, problem: 'Failed, 2026-12-09T03:04:00.000Z: no space left', note: null },
      'p9m-bobs': { enabled: true, last_success: entry(8).at, problem: 'Missed, 2026-12-09T04:30:00.000Z: the upload ahead was not done', note: null },
      'p9m-mine': { enabled: false, last_success: null, problem: null, note: null },
    })
  })

  it('a damaged backup.json is a problem, not a 500', async () => {
    fs.writeFileSync(path.join(root, 'sandboxes', ANN, 'p9m-shop', STATE_FILE), '{"backupId":')
    expect((await backups())['p9m-shop']).toEqual({ enabled: false, last_success: null, problem: expect.stringMatching(/damaged/), note: null })
  })

  it('a token\'s: without where the storage is', async () => {
    updateBackupState('p9m-shop', s => ({ ...s, last: { at: '2026-12-09T03:04:00.000Z', result: 'failed', message: `cannot reach ${STORAGE}` } }))
    const problem = (await backups(ANN_TOKEN))['p9m-shop'].problem
    expect(problem).toMatch(/^Failed, .*: cannot reach …$/)
  })
})

describe('without BACKUP_REPOSITORY', () => {
  beforeEach(() => { vi.stubEnv('BACKUP_REPOSITORY', '') })

  it('the routes are not there, and nothing says backups exist', async () => {
    expect((await read('p9m-shop')).status).toBe(404)
    expect((await change('p9m-mine', { enabled: true, cron: '0 3 * * *', time_zone: 'UTC' })).status).toBe(404)
    expect((await now('p9m-shop')).status).toBe(404)
    expect((await restoreOf('p9m-shop', snap(7), { in_place: true })).status).toBe(404)
    expect(backupState('p9m-mine')).toBeNull()
    expect(scheduler.backUpNow).not.toHaveBeenCalled()
    const all = await (await list(new Request('http://p9m.lvh.me/sandboxes', { headers: ADMIN }))).json()
    for (const s of all) expect(s).not.toHaveProperty('backup')
    expect(await (await summary(new Request('http://p9m.lvh.me/sandboxes/summary', { headers: ADMIN }))).json()).not.toHaveProperty('backups')
  })
})

describe('the admin\'s overview: GET /sandboxes/summary', () => {
  const sum = async (h: Record<string, string>) => (await summary(new Request('http://p9m.lvh.me/sandboxes/summary', { headers: h }))).json()

  it('the upkeep\'s last result and the deleted sandboxes whose backups are kept, for the admin only', async () => {
    noteUpkeep({ at: '2026-12-07T02:00:00.000Z', result: 'failed', message: 'check: pack 3f1 is damaged' })
    recordDeleted({ backupId: 'old', name: 'p9m-gone', owner: BOB, runtime: 'sysbox', deletedAt: '2026-12-05T10:00:00.000Z', backups: [entry(4), entry(3)] })
    recordDeleted({ backupId: 'none', name: 'p9m-empty', owner: BOB, runtime: 'sysbox', deletedAt: '2026-12-05T10:00:00.000Z', backups: [] })
    expect((await sum(ADMIN)).backups).toEqual({
      upkeep: { at: '2026-12-07T02:00:00.000Z', result: 'failed', message: 'check: pack 3f1 is damaged' },
      deleted: [{ name: 'p9m-gone', owner: BOB, deleted_at: '2026-12-05T10:00:00.000Z', kept_until: '2027-01-04T10:00:00.000Z', backups: 2, last_backup_at: entry(4).at }],
      storage: null,
      problem: null,
    })
    expect(await sum(ANN_TOKEN)).not.toHaveProperty('backups')
  })

  it("the storage's size as last measured, and when", async () => {
    await measureStorage({ size: async () => 3_400_000_000 }, new AbortController().signal, () => new Date('2026-12-12T15:10:00Z'))
    noteUpkeep({ at: '2026-12-12T15:00:00.000Z', result: 'ok' })
    expect((await sum(ADMIN)).backups.storage).toEqual({ size: 3_400_000_000, measured_at: '2026-12-12T15:10:00.000Z' })
  })

  it('a damaged list of deleted sandboxes is a problem, not a 500', async () => {
    fs.writeFileSync(path.join(root, 'backups-deleted.json'), '[{')
    expect((await sum(ADMIN)).backups).toMatchObject({ upkeep: null, deleted: [], problem: expect.stringMatching(/cannot be read/) })
  })
})
