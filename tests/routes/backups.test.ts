import fs from 'fs'
import os from 'os'
import path from 'path'
import { finishJob, resetJobsForTests, type RestoreJob } from '../../services/backup/restoreJobs'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backups-page-'))
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
vi.stubEnv('UI_HOST', 'p9m.example.com')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(root, 'key'))
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@x')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const scheduler = vi.hoisted(() => ({
  backUpNow: vi.fn<(name: string) => 'queued' | 'already'>(),
  queueRestore: vi.fn<(name: string, job: () => Promise<unknown>) => 'queued' | 'already'>(),
  backupsLeftOff: () => false,
  askedOf: vi.fn<(name: string) => 'backup' | 'restore' | null>(),
}))
vi.mock('../../services/backup/scheduler', () => scheduler)
const run = vi.hoisted(() => ({ jobOf: vi.fn<(name: string) => 'ahead' | 'stopped' | 'restore' | null>() }))
vi.mock('../../services/backup/run', () => run)
const restore = vi.hoisted(() => ({ restoreInPlace: vi.fn<(...args: unknown[]) => Promise<void>>(), runRestoreAsNew: vi.fn<(rj: RestoreJob) => Promise<void>>() }))
vi.mock('../../services/backup/restore', () => restore)
// The name the server draws for a restore as new
const drawn = vi.hoisted(() => ({ name: vi.fn<() => string | null>() }))
vi.mock('../../services/sandboxNames', async importActual => ({ ...await importActual<typeof import('../../services/sandboxNames')>(), freeRawName: () => drawn.name() }))

const { createSession } = await import('../../services/session')
const { nextAfterSignIn } = await import('../../services/appAccess/start')
const { backupState, newBackupState, STATE_FILE } = await import('../../services/backup/state')
const { recordDeleted } = await import('../../services/backup/stateWrite')
const { updateBackupState, writeBackupState } = await import('../../services/backup/stateWrite')
const { changeHold, failHold, holdSandbox } = await import('../../services/holdWrite')
const { removeOnce } = await import('../../services/removing')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { withMounts } = await import('../../services/hostMounts')
const { headlessPage } = await import('../../services/ui/headlessPage')
const { default: get } = await import('../../routes/backups/GET')
const { default: post } = await import('../../routes/backups/POST')
type BackupState = import('../../services/backup/state').BackupState
type BackupEntry = import('../../services/backup/state').BackupEntry

const PAGE = 'https://p9m.example.com/backups'
const ANN = 'ann@x', BOB = 'bob@x'
const snap = (n: number) => String(n).padStart(64, '0')
const entry = (n: number, over: Partial<BackupEntry> = {}): BackupEntry => ({ id: snap(n), at: `2026-12-0${n}T03:04:00.000Z`, stoppedMs: 70_000, ...over })
const dirOf = (name: string, owner = ANN) => path.join(root, 'sandboxes', owner, name)
const compose = (owner: string) => `services:\n  sandbox:\n    image: x\n    labels:\n      p9m.owner: ${JSON.stringify(owner)}\n`

function make(name: string, owner = ANN, state: Partial<BackupState> | null = {}): void {
  fs.mkdirSync(dirOf(name, owner), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name, owner), 'docker-compose.yml'), compose(owner))
  forgetSandboxDir()
  if (state) writeBackupState(name, { ...newBackupState({ cron: '0 3 * * *', timeZone: 'Europe/Budapest' }, new Date('2026-12-01T00:00:00Z')), backups: [entry(8), entry(7)], ...state })
}
const deleted = (over: object = {}) => recordDeleted({ backupId: 'old-id', name: 'p9m-gone', owner: ANN, runtime: 'sysbox', deletedAt: '2026-12-05T10:00:00.000Z', backups: [entry(4)], ...over })
/** Held with its restore failed */
function failRestore(name: string, message = 'reason X'): void {
  holdSandbox(name, 'backup', true)
  changeHold(name, 'restore', snap(8))
  failHold(name, message)
}
/** While it is being deleted */
async function whileRemoving(name: string, what: () => Promise<void>): Promise<void> {
  let done!: (s: string) => void
  const removing = removeOnce(name, () => new Promise(r => { done = r }))
  try { await what() } finally { done(''); await removing }
}

const cookie = (sub: string, role: 'user' | 'admin' = 'user') => `__Host-p9m_session=${createSession(sub, role)}`
const page = (c: string | null = cookie(ANN), headers: Record<string, string> = {}) => get(new Request(PAGE, { headers: { host: 'p9m.example.com', ...(c ? { cookie: c } : {}), ...headers } }))
const text = async (c?: string) => (await page(c)).text()
type Fields = Record<string, string> | string[][]
const send = (fields: Fields, c: string | null = cookie(ANN), headers: Record<string, string> = {}) => post(new Request(PAGE, {
  method: 'POST', body: new URLSearchParams(fields),
  headers: { host: 'p9m.example.com', origin: 'https://p9m.example.com', ...(c ? { cookie: c } : {}), ...headers },
}))
const noteOf = (res: Response) => /^__Host-p9m_backups=[^;]+(?=;.*HttpOnly.*Secure$)/.exec(res.headers.get('set-cookie') ?? '')?.[0]
/** A POST, and what the page then says about it */
async function told(fields: Fields, c = cookie(ANN)): Promise<string> {
  const res = await send(fields, c)
  expect([res.status, res.headers.get('location')]).toEqual([303, '/backups'])
  return /<p class="bk-note[^"]*" role="status">(.*?)<\/p>/s.exec(await text(`${c}; ${noteOf(res)}`))?.[1] ?? ''
}
/** A sandbox's part of the page */
const part = (html: string, name: string) => new RegExp(`<section class="bk-box" data-box="${name}">.*?</section>`, 's').exec(html)?.[0] ?? ''
const boxes = (html: string) => [...html.matchAll(/data-box="([^"]+)"/g)].map(m => m[1])

const ON = { sandbox: 'p9m-shop', do: 'on', when: 'daily', time: '04:30', tz: 'Europe/Budapest' }
const OFF = { sandbox: 'p9m-shop', do: 'off' }
const NOW = { sandbox: 'p9m-shop', do: 'now' }
const NEW = { sandbox: 'p9m-shop', do: 'restore', entry: snap(7), how: 'new' }
const IN_PLACE = { sandbox: 'p9m-shop', do: 'restore', entry: snap(7), how: 'in_place', name: 'shop' }
const ALL: Record<string, string>[] = [ON, OFF, NOW, NEW, IN_PLACE]
/** How often a backup and a restore were begun */
const begun = () => [scheduler.backUpNow.mock.calls.length, scheduler.queueRestore.mock.calls.length]

beforeEach(() => {
  drawn.name.mockReset().mockReturnValue('shop2')
  vi.stubEnv('BACKUP_REPOSITORY', 's3:https://s3.storage.io/corp-bucket')
  vi.stubEnv('BACKUP_PASSWORD', 'hunter2')
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true })
  forgetSandboxDir()
  scheduler.backUpNow.mockReset().mockReturnValue('queued')
  scheduler.queueRestore.mockReset().mockReturnValue('queued')
  scheduler.askedOf.mockReset().mockReturnValue(null)
  run.jobOf.mockReset().mockReturnValue(null)
  restore.restoreInPlace.mockReset().mockResolvedValue()
  // As the real one: the job is over once it ends
  restore.runRestoreAsNew.mockReset().mockImplementation(async rj => finishJob(rj))
  resetJobsForTests()
})
afterEach(async () => {
  // What was queued ends: it is not under way in the next test
  for (const [, job] of scheduler.queueRestore.mock.calls) await job()
  vi.restoreAllMocks()
  vi.stubEnv('USER_HOST', 'off')
})

describe('who gets the page', () => {
  beforeEach(() => make('p9m-shop'))

  it('not signed in: to the sign-in, and back here after it', async () => {
    for (const res of [await page(null), await send(ON, null)]) {
      expect([res.status, res.headers.get('location')]).toEqual([303, '/login'])
      const next = res.headers.get('set-cookie')!.split(';')[0]
      expect(nextAfterSignIn(new Request(PAGE, { headers: { cookie: next } }))).toBe('/backups')
    }
    expect(backupState('p9m-shop')!.schedule.cron).toBe('0 3 * * *')
  })
  it('a token is no sign-in', async () => {
    vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
    for (const authorization of ['Bearer p9m_whatever', 'Bearer admin-secret']) {
      expect((await page(null, { authorization })).headers.get('location')).toBe('/login')
      for (const f of ALL) expect((await send(f, null, { authorization })).headers.get('location')).toBe('/login')
    }
    expect(begun()).toEqual([0, 0])
  })
  it("a user on the admin's address: the same page on the users' one", async () => {
    vi.stubEnv('USER_HOST', 'sbx.example.com')
    expect((await page()).headers.get('location')).toBe('https://sbx.example.com/backups')
    expect((await page(null)).headers.get('location')).toBe('https://sbx.example.com/backups')
    expect((await page(cookie(ANN), { host: 'sbx.example.com' })).status).toBe(200)
    expect((await page(cookie('admin', 'admin'))).status).toBe(200)
  })
  it("another site's POST, also a sandbox's app's: 403, nothing done", async () => {
    for (const origin of ['https://evil.example', 'https://shop-web.example.com', 'null', '']) {
      for (const f of ALL) expect((await send(f, cookie(ANN), { origin })).status).toBe(403)
    }
    expect(begun()).toEqual([0, 0])
    expect(backupState('p9m-shop')).toMatchObject({ enabled: true, schedule: { cron: '0 3 * * *' } })
  })
  it('without BACKUP_REPOSITORY: no page, and no link to it', async () => {
    expect(await headlessPage(ANN, true).text()).toContain('href="/backups"')
    vi.stubEnv('BACKUP_REPOSITORY', '')
    expect([await page(), await page(null), await send(OFF), await send(OFF, null)].map(r => r.status)).toEqual([404, 404, 404, 404])
    expect(backupState('p9m-shop')!.enabled).toBe(true)
    expect(await headlessPage(ANN, false).text()).not.toMatch(/backups/i)
  })
  it('cannot be framed, or kept', async () => {
    const res = await page()
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
})

describe('a qemu sandbox', () => {
  it('is said not to be backed up yet, with no form, and every button of the page is refused', async () => {
    make('p9m-vm', ANN, null)
    const file = path.join(dirOf('p9m-vm'), 'docker-compose.yml')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('p9m.owner:', 'p9m.runtime: qemu\n      p9m.owner:'))
    const box = part(await text(), 'p9m-vm')
    expect(box).toContain('Backups of qemu sandboxes are not available yet')
    expect(box).not.toContain('<form')
    for (const f of [{ ...ON, sandbox: 'p9m-vm' }, { ...NOW, sandbox: 'p9m-vm' }]) {
      expect(await told(f)).toContain('Backups of qemu sandboxes are not available yet')
    }
    expect(begun()).toEqual([0, 0])
  })
})

describe("nobody sees another's", () => {
  it("the owner's are listed, with the deleted ones that have backups", async () => {
    make('p9m-shop'); make('p9m-blog', ANN, null); make('p9m-secret', BOB)
    fs.mkdirSync(dirOf('p9m-half', 'admin'), { recursive: true }) // without a compose file nothing says whose it is
    deleted()
    deleted({ backupId: 'none', name: 'p9m-empty', backups: [] })
    deleted({ backupId: 'bobs', name: 'p9m-bobs', owner: BOB })
    // There again, with its id: not deleted any more
    deleted({ backupId: backupState('p9m-shop')!.backupId, name: 'p9m-shop' })
    expect(boxes(await text())).toEqual(['p9m-blog', 'p9m-shop', 'p9m-gone'])
    expect(boxes(await text(cookie(BOB)))).toEqual(['p9m-secret', 'p9m-bobs'])
    for (const c of [cookie('admin', 'admin'), cookie('boss@x', 'admin')]) expect(boxes(await text(c))).toEqual([])
  })
  it("the admin's own, as any owner's", async () => {
    make('p9m-mine', 'boss@x')
    expect(boxes(await text(cookie('boss@x', 'admin')))).toEqual(['p9m-mine'])
    expect(await told({ ...NOW, sandbox: 'p9m-mine' }, cookie('boss@x', 'admin'))).toContain('mine')
    expect(scheduler.backUpNow).toHaveBeenCalledWith('p9m-mine')
  })
  it("a POST about another's is answered like one about none, and does nothing", async () => {
    make('p9m-secret', BOB)
    deleted({ backupId: 'bobs', owner: BOB })
    const before = backupState('p9m-secret')!
    const same = async (others: Response, none: Response) => {
      expect([others.status, none.status]).toEqual([403, 403])
      expect(await others.text()).toBe(await none.text())
    }
    for (const c of [cookie(ANN), cookie('admin', 'admin')]) {
      for (const f of [...ALL, { ...IN_PLACE, name: 'secret' }]) await same(await send({ ...f, sandbox: 'p9m-secret' }, c), await send({ ...f, sandbox: 'p9m-none' }, c))
      const restoring = (id: string) => send({ deleted: id, do: 'restore', entry: snap(4), how: 'new' }, c)
      for (const id of ['bobs', before.backupId]) await same(await restoring(id), await restoring('none'))
    }
    expect(backupState('p9m-secret')).toEqual(before)
    expect(begun()).toEqual([0, 0])
  })
  it("a backup of another's, asked for as one of an own sandbox: not there", async () => {
    make('p9m-shop'); make('p9m-secret', BOB, { backups: [entry(3)] })
    for (const f of [NEW, IN_PLACE]) expect(await told({ ...f, entry: snap(3) })).toContain('no longer there')
    expect(begun()).toEqual([0, 0])
  })
})

describe('what the page shows', () => {
  const MEANS = 'At this time the sandbox stops, usually for a minute or two. What was only in memory is lost, and a container without a restart policy does not start again by itself. Its data goes, encrypted, to the storage the administrator set up.'

  it('a sandbox without backups: off, and what turning them on means', async () => {
    make('p9m-shop', ANN, null)
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain(MEANS)
    expect(html).toContain('>Off<')
    expect(html).not.toMatch(/value="(now|off|restore)"/)
  })
  it('one with backups: the schedule, the last one, and each to restore', async () => {
    make('p9m-shop', ANN, { last: { at: '2026-12-08T03:05:10.000Z', result: 'ok' } })
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain('<h2>shop</h2>')
    expect(html).toContain('>On<')
    expect(html).toContain('Every day at 03:00')
    expect(html).toContain('Europe/Budapest')
    expect(html).toContain('<time datetime="2026-12-08T03:05:10.000Z">8 Dec 2026, 03:05 UTC</time>, stopped for 1 min 10 s')
    for (const n of [7, 8]) expect(html).toContain(`<input type="hidden" name="entry" value="${snap(n)}">`)
    for (const how of ['new', 'in_place']) expect(html).toContain(`name="how" value="${how}"`)
    for (const what of ['now', 'off', 'on']) expect(html).toContain(`name="do" value="${what}"`)
    expect(html).not.toContain(MEANS)
    expect(html).not.toContain('⚠')
  })
  it("each backup's size and what it added, and about what they take in the storage; none where restic did not say", async () => {
    const G = 1024 ** 3, M = 1024 ** 2
    make('p9m-shop', ANN, { backups: [entry(8, { size: 4.8 * G, added: 35 * M }), entry(7), entry(6, { size: 4.7 * G, added: 1.2 * G })] })
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain('8 Dec 2026, 03:04 UTC</time> <span class="muted bk-size">4.8 GB, 35 MB new</span>')
    expect(html.match(/bk-size/g)).toHaveLength(2)
    expect(html).toContain('<span class="muted">about 1.2 GB in storage</span>')
    make('p9m-blog')
    expect(part(await text(), 'p9m-blog')).not.toMatch(/bk-size|in storage/)
    deleted({ backups: [entry(4, { size: 2 * G, added: 600 * M })] })
    const gone = part(await text(), 'p9m-gone')
    expect(gone).toContain('2 GB, 600 MB new')
    expect(gone).toContain('about 600 MB in storage')
  })
  it('turned off: what there is stays, and it can be backed up now', async () => {
    make('p9m-shop', ANN, { enabled: false })
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain('>Off<')
    for (const what of ['now', 'on', 'restore']) expect(html).toContain(`name="do" value="${what}"`)
    expect(html).not.toContain('name="do" value="off"')
    expect(html).toContain(MEANS)
  })
  it('the form holds the schedule it has', async () => {
    const form = async (cron: string) => {
      updateBackupState('p9m-shop', s => ({ ...s, schedule: { cron, timeZone: 'UTC' } }))
      return part(await text(), 'p9m-shop')
    }
    make('p9m-shop')
    const daily = await form('30 14 * * *')
    expect(daily).toContain('value="daily" checked')
    expect(daily).toContain('name="time" value="14:30"')
    const weekly = await form('5 6 * * 2')
    expect(weekly).toContain('value="weekly" checked')
    expect(weekly).toContain('<option value="2" selected>Tuesday')
    const cron = await form('0 3 1 * *')
    expect(cron).toContain('value="cron" checked')
    expect(cron).toContain('name="cron" value="0 3 1 * *"')
  })
  it('without JavaScript times are in UTC, and the page says so', async () => {
    make('p9m-shop')
    const html = await text()
    expect(html).toContain('Times are in <span data-zone>UTC</span>')
    expect(part(html, 'p9m-shop')).toContain('<input type="hidden" name="tz" value="UTC" data-tz>')
  })
  it.each<[NonNullable<BackupState['last']>, RegExp]>([
    [{ at: '2026-12-08T03:05:00Z', result: 'failed', message: 'reason X' }, /⚠ Failed[\s\S]*reason X/],
    [{ at: '2026-12-08T03:05:00Z', result: 'missed', message: 'reason X' }, /⚠ Missed[\s\S]*reason X/],
    [{ at: '2026-12-08T03:05:00Z', result: 'nothing_new' }, /nothing new/],
    // It worked, and the sandbox did not start again
    [{ at: '2026-12-08T03:05:00Z', result: 'ok', message: 'reason X' }, /⚠ reason X/],
  ])('how the last one went: %o', async (last, shown) => {
    make('p9m-shop', ANN, { last })
    expect(part(await text(), 'p9m-shop')).toMatch(shown)
  })
  it.each<[NonNullable<BackupState['lastRestore']>, RegExp]>([
    [{ at: '2026-12-08T05:00:00Z', backupAt: '2026-12-07T03:04:00Z', result: 'ok' }, /Restored to the backup of <time datetime="2026-12-07T03:04:00.000Z">/],
    [{ at: '2026-12-08T05:00:00Z', backupAt: '2026-12-07T03:04:00Z', as: 'p9m-shop2', result: 'ok', message: 'reason X' }, /Restored as <b>shop2<\/b>[\s\S]*⚠ reason X/],
    [{ at: '2026-12-08T05:00:00Z', result: 'failed', message: 'reason X' }, /⚠ Restoring failed[\s\S]*reason X/],
    [{ at: '2026-12-08T05:00:00Z', backupAt: '2026-12-07T03:04:00Z', as: 'p9m-shop2', result: 'failed' }, /⚠ Restoring the backup of <time[^>]*>[^<]*<\/time> as <b>shop2<\/b> failed/],
  ])('how the last restore went: %o', async (lastRestore, shown) => {
    make('p9m-shop', ANN, { lastRestore })
    deleted({ lastRestore })
    const html = await text()
    for (const name of ['p9m-shop', 'p9m-gone']) expect(part(html, name)).toMatch(shown)
  })
  it("one brought back from another server's backups: said, and neither turned on, backed up now nor restored in place", async () => {
    make('p9m-shop', ANN, { enabled: false, foreign: { enabled: true } })
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain('Its backups stay off until the administrator confirms, with restore-backups, that the old server it was brought back from is gone')
    expect(html).toContain('>Off<')
    for (const what of ['now', 'on', 'off']) expect(html).not.toContain(`name="do" value="${what}"`)
    expect(html).toContain('name="how" value="new"')
    expect(html).not.toContain('name="how" value="in_place"')
  })
  it("a sandbox with the server's folders mounted: they are not backed up", async () => {
    make('p9m-shop'); make('p9m-blog', ANN, null)
    const note = "Not backed up: the server's folders mounted into it"
    expect(await text()).not.toContain(note)
    for (const name of ['p9m-shop', 'p9m-blog']) fs.writeFileSync(path.join(dirOf(name), 'docker-compose.yml'), withMounts(compose(ANN), [{ host: '/srv/shared', target: '/mnt/shared', readonly: true }], { stack: 'p9m', roots: ['/srv'] }))
    const html = await text()
    for (const name of ['p9m-shop', 'p9m-blog']) expect(part(html, name)).toContain(note)
    expect(html).not.toContain('/srv/shared')
  })
  it('a deleted one: only as a new sandbox', async () => {
    deleted()
    const html = part(await text(), 'p9m-gone')
    expect(html).toContain('<time datetime="2026-12-05T10:00:00.000Z">')
    // BACKUP_KEEP_DELETED
    expect(html).toContain('<time datetime="2027-01-04T10:00:00.000Z">')
    expect(html).toContain('<input type="hidden" name="deleted" value="old-id">')
    expect(html).toContain('name="how" value="new"')
    expect(html).not.toMatch(/value="(in_place|now|on|off)"/)
    expect(html).not.toContain('name="sandbox"')
  })
  it('what is being done: no buttons for it meanwhile, and the page keeps looking', async () => {
    make('p9m-shop')
    expect(await text()).not.toContain('data-busy')
    const shown = async (job: ReturnType<typeof run.jobOf>, asked: ReturnType<typeof scheduler.askedOf>) => {
      run.jobOf.mockReturnValue(job)
      scheduler.askedOf.mockReturnValue(asked)
      const html = await text()
      expect(html).toContain('data-busy')
      return part(html, 'p9m-shop')
    }
    for (const [job, asked, says] of [
      ['stopped', null, 'Being backed up'], ['restore', 'restore', 'Being restored'], [null, 'restore', 'Waiting for its turn to be restored'],
      [null, 'backup', 'Waiting for its turn to be backed up'], ['ahead', 'backup', 'Being backed up'],
    ] as const) {
      const html = await shown(job, asked)
      expect(html).toContain(says)
      expect(html).not.toMatch(/value="(now|restore)"/)
    }
    const ahead = await shown('ahead', null)
    expect(ahead).toContain('Uploading')
    for (const what of ['now', 'restore']) expect(ahead).toContain(`value="${what}"`)
  })
  it('a restore that failed: said, with its backups to restore, the safety one among them', async () => {
    make('p9m-shop', ANN, { backups: [entry(8, { safetyUntil: '2026-12-15T03:04:00Z' }), entry(7)] })
    expect(part(await text(), 'p9m-shop')).toContain('What it holds now is backed up first')
    expect(part(await text(), 'p9m-shop')).toMatch(/what it held before a restore, kept until <time datetime="2026-12-15/)
    failRestore('p9m-shop')
    const html = part(await text(), 'p9m-shop')
    expect(html).toMatch(/⚠ Its last restore did not finish: reason X/)
    expect(html).toContain('what it held before the restore that failed')
    expect(html).toContain('What the failed restore left in it is not backed up')
    expect(html).not.toContain('backed up first')
    expect(html).toContain(`name="entry" value="${snap(8)}"`)
    expect(html).toContain('value="in_place"')
    expect(html).not.toContain('value="now"')
    run.jobOf.mockReturnValue('restore') // once more
    expect(part(await text(), 'p9m-shop')).not.toContain('did not finish')
  })
  it('a new one whose restore failed: to be deleted, not restored', async () => {
    make('p9m-shop', ANN, null)
    failRestore('p9m-shop')
    const html = part(await text(), 'p9m-shop')
    expect(html).toContain('reason X')
    expect(html).toContain('deleted')
    expect(html).not.toContain('<form')
    expect(await told(ON)).toContain('being restored')
    expect(backupState('p9m-shop')).toBeNull()
  })
  it('one that is being deleted: nothing to do with it', async () => {
    make('p9m-shop')
    await whileRemoving('p9m-shop', async () => {
      const html = part(await text(), 'p9m-shop')
      expect(html).toContain('Being deleted')
      expect(html).not.toContain('<form')
    })
  })
  it('a damaged backup.json: that one says so, the others are as usual', async () => {
    make('p9m-blog'); make('p9m-shop'); make('p9m-odd', ANN, { schedule: { cron: 5, timeZone: 'UTC' } as never })
    fs.writeFileSync(path.join(dirOf('p9m-blog'), STATE_FILE), '{ "hunter')
    const html = await text()
    for (const name of ['p9m-blog', 'p9m-odd']) {
      expect(part(html, name)).toContain('⚠')
      expect(part(html, name)).not.toContain('<form')
    }
    expect(part(html, 'p9m-shop')).toContain('value="now"')
    expect(html).not.toContain('hunter')
  })
  it('a damaged list of the deleted ones: the sandboxes are as usual', async () => {
    make('p9m-shop')
    fs.writeFileSync(path.join(root, 'backups-deleted.json'), 'x')
    const html = await text()
    expect(boxes(html)).toEqual(['p9m-shop'])
    expect(html).toContain('⚠')
  })
  it('a restore as a new one shows with what it is of, until it is over', async () => {
    make('p9m-shop')
    let end!: (name: string) => void
    restore.runRestoreAsNew.mockImplementation(rj => new Promise(r => { end = () => { finishJob(rj); r() } }))
    await send(NEW)
    expect(part(await text(), 'p9m-shop')).toContain('Being restored as <b>shop2</b>')
    const over = scheduler.queueRestore.mock.calls[0][1]()
    expect(await text()).toContain('data-busy')
    end('p9m-shop2')
    await over
    expect(await text()).not.toContain('Being restored as')
    restore.runRestoreAsNew.mockImplementation(async rj => finishJob(rj)) // afterEach runs it again
  })

  it('everything is escaped', async () => {
    const X = '<img src=x onerror=alert(1)>"\''
    make('p9m-shop', ANN, {
      schedule: { cron: X, timeZone: X }, last: { at: X, result: 'failed', message: X }, backups: [{ id: X, at: X, stoppedMs: null, safetyUntil: X }],
      lastRestore: { at: X, backupAt: X, as: X, result: 'failed', message: X },
    })
    deleted({ backupId: X, name: X, deletedAt: X, backups: [{ id: X, at: X, stoppedMs: null }], lastRestore: { at: X, as: X, result: 'ok', message: X } })
    make('p9m-held')
    failRestore('p9m-held', X)
    for (const html of [await text(), await text(cookie(X)), await told({ ...ON, tz: X })]) {
      expect(html).toContain('&lt;img src=x')
      expect(html).not.toContain('<img src=x')
    }
  })
  it('no secrets: not where the storage is either', async () => {
    const message = 'The backup storage cannot be reached: Head "https://s3.storage.io/corp-bucket/config": EOF'
    make('p9m-shop', ANN, { last: { at: '2026-12-08T03:05:00Z', result: 'failed', message }, lastRestore: { at: '2026-12-08T03:05:00Z', result: 'failed', message: `${message}.` } })
    make('p9m-held')
    failRestore('p9m-held', message)
    deleted({ lastRestore: { at: '2026-12-08T03:05:00Z', result: 'failed', message } })
    const html = await text()
    expect(html.match(/The backup storage cannot be reached/g)).toHaveLength(4)
    expect(html).not.toMatch(/storage\.io|corp-bucket|hunter2/)
  })
})

describe('long lists, without script', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => entry((i % 9) + 1))
  it('20 backups of a sandbox, the rest behind More', async () => {
    make('p9m-shop', ANN, { backups: many(30) })
    const html = part(await text(), 'p9m-shop')
    const [shown, rest] = html.split('<details class="more-rest">')
    expect(shown.match(/<li class="bk-entry">/g)).toHaveLength(20)
    expect(rest).toContain('<span class="when-closed">More (10)<span class="sr-only">: show 10 more backups</span></span>')
    expect(rest).toContain('</summary><ul><li class="bk-entry">')
    expect(rest.match(/<li class="bk-entry">/g)).toHaveLength(10)
  })
  it('20 sandboxes, the rest behind More; one with a failed restore stays outside', async () => {
    for (let i = 10; i < 40; i++) make(`p9m-s${i}`, ANN, null)
    make('p9m-zz', ANN)
    failRestore('p9m-zz')
    const [shown, rest] = (await text()).split('<details class="more-rest">')
    expect(boxes(shown)).toHaveLength(21)
    expect(boxes(shown)).toContain('p9m-zz')
    expect(boxes(rest)).toHaveLength(10)
  })
  it('a sandbox and a deleted one whose last restore failed stay outside', async () => {
    for (let i = 10; i < 40; i++) make(`p9m-s${i}`, ANN, null)
    const lastRestore = { at: '2026-12-08T00:00:00Z', result: 'failed' as const, message: 'no room' }
    make('p9m-zz', ANN, { lastRestore })
    for (let i = 10; i < 40; i++) deleted({ backupId: `d${i}`, name: `p9m-d${i}` })
    deleted({ backupId: 'dz', name: 'p9m-dz', lastRestore })
    const html = await text()
    const outside = html.replace(/<details class="more-rest">.*?(?=<h2 class="bk-deleted">|<\/div>\s*<\/main>)/gs, '')
    expect(boxes(outside)).toContain('p9m-zz')
    expect(boxes(outside)).toContain('p9m-dz')
  })
})

describe('turning on and off', () => {
  it('on: from now on, not for a time that has passed', async () => {
    make('p9m-shop', ANN, null)
    const before = Date.now()
    expect(await told(ON)).toBe('shop: backups are on. Every day at 04:30 (Europe/Budapest).')
    const state = backupState('p9m-shop')!
    expect(state).toMatchObject({ enabled: true, schedule: { cron: '30 4 * * *', timeZone: 'Europe/Budapest' }, backups: [] })
    expect(Date.parse(state.enabledAt)).toBeGreaterThanOrEqual(before)
  })
  it('off, and on again: the id and the backups stay', async () => {
    make('p9m-shop')
    const { backupId, backups } = backupState('p9m-shop')!
    expect(await told(OFF)).toContain('off')
    expect(backupState('p9m-shop')).toMatchObject({ enabled: false, backupId, backups, enabledAt: '2026-12-01T00:00:00.000Z' })
    const before = Date.now()
    await told(ON)
    expect(backupState('p9m-shop')).toMatchObject({ enabled: true, backupId, backups })
    expect(Date.parse(backupState('p9m-shop')!.enabledAt)).toBeGreaterThanOrEqual(before)
  })
  it('off, of one that never was on: nothing is written', async () => {
    make('p9m-shop', ANN, null)
    await told(OFF)
    expect(backupState('p9m-shop')).toBeNull()
  })
  it('a changed schedule counts from now, too', async () => {
    make('p9m-shop')
    const before = Date.now()
    await told({ ...ON, when: 'weekly', day: '1' })
    const state = backupState('p9m-shop')!
    expect(state.schedule).toEqual({ cron: '30 4 * * 1', timeZone: 'Europe/Budapest' })
    expect(Date.parse(state.enabledAt)).toBeGreaterThanOrEqual(before)
  })
  it('cron, and UTC where the browser told no zone', async () => {
    make('p9m-shop')
    await told({ ...ON, when: 'cron', cron: ' 0 3  1 * * ', tz: '' })
    expect(backupState('p9m-shop')!.schedule).toEqual({ cron: '0 3 1 * *', timeZone: 'UTC' })
  })
  it.each<[string, Record<string, string>, string]>([
    ['too often', { when: 'cron', cron: '0 * * * *' }, '24h'],
    ['one that never comes', { when: 'cron', cron: '0 0 31 2 *' }, 'never comes'],
    ['no cron', { when: 'cron' }, 'five fields'],
    ['no time zone there is', { tz: 'Mars/Base' }, 'time zone'],
    ['no time', { time: '25:00' }, '03:00'],
    ['no day', { when: 'weekly', day: '8' }, 'day'],
    ['something else', { when: 'hourly' }, 'form'],
    ['a long cron', { when: 'cron', cron: `0 3 * * ${'1,'.repeat(200)}1` }, 'form'],
  ])('%s: refused, saying why, and nothing changes', async (_, over, why) => {
    make('p9m-shop')
    const before = backupState('p9m-shop')
    expect(await told({ ...ON, ...over })).toContain(why)
    expect(backupState('p9m-shop')).toEqual(before)
  })
  it("the admin's own: as often as they like", async () => {
    make('p9m-mine', 'boss@x')
    await told({ ...ON, sandbox: 'p9m-mine', when: 'cron', cron: '0 * * * *' }, cookie('boss@x', 'admin'))
    expect(backupState('p9m-mine')!.schedule.cron).toBe('0 * * * *')
  })
  it('a field twice, a file, or neither or both of sandbox and deleted: refused', async () => {
    make('p9m-shop'); deleted()
    const before = backupState('p9m-shop')
    const forms: Fields[] = [
      [...Object.entries(ON), ['time', '05:00']], [...Object.entries(ON), ['sandbox', 'p9m-shop']], { ...ON, sandbox: '' }, { ...ON, deleted: 'old-id' },
      { ...ON, do: 'else' }, { ...ON, deleted: 'old-id', sandbox: '' }, { ...NEW, sandbox: 'p9m-shop', deleted: 'old-id' },
    ]
    for (const f of forms) expect(await told(f)).toContain('form')
    const form = new FormData()
    for (const [k, v] of Object.entries(ON)) form.append(k, k === 'time' ? new File(['04:30'], 'x') : v)
    const headers = { host: 'p9m.example.com', origin: 'https://p9m.example.com', cookie: cookie(ANN) }
    expect((await post(new Request(PAGE, { method: 'POST', body: form, headers }))).status).toBe(303)
    expect((await post(new Request(PAGE, { method: 'POST', body: '{', headers: { ...headers, 'content-type': 'application/json' } }))).status).toBe(303)
    expect(backupState('p9m-shop')).toEqual(before)
    expect(begun()).toEqual([0, 0])
  })
  it('one that is being deleted: refused', async () => {
    make('p9m-shop', ANN, null)
    await whileRemoving('p9m-shop', async () => { expect(await told(ON)).toContain('being deleted') })
    expect(backupState('p9m-shop')).toBeNull()
  })
  it('a damaged backup.json stays as it is', async () => {
    make('p9m-shop')
    const file = path.join(dirOf('p9m-shop'), STATE_FILE)
    fs.writeFileSync(file, 'x')
    for (const f of ALL) expect(await told(f)).toContain('did not work')
    expect(fs.readFileSync(file, 'utf8')).toBe('x')
    expect(begun()).toEqual([0, 0])
  })
})

describe('what a POST did', () => {
  beforeEach(() => make('p9m-shop'))

  it('is said on the next page, not on the one after it', async () => {
    const res = await page(`${cookie(ANN)}; ${noteOf(await send(OFF))}`)
    expect(await res.text()).toContain('role="status"')
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-p9m_backups=;.*Max-Age=0/)
    expect(await text()).not.toContain('role="status"')
  })
  it("nothing else gets there: not from the address, not unsigned, not another's, not an old one", async () => {
    const note = noteOf(await send(OFF))
    const shows = async (c: string) => (await text(c)).includes('role="status"')
    expect(await shows(`${cookie(ANN)}; ${note}`)).toBe(true)
    expect(await shows(`${cookie(BOB)}; ${note}`)).toBe(false)
    expect(await shows(`${cookie(ANN)}; ${note}x`)).toBe(false)
    expect(await shows(`${cookie(ANN)}; __Host-p9m_backups=${createSession(ANN, 'user')}`)).toBe(false)
    const res = await get(new Request(`${PAGE}?note=Call+555&error=Call+555`, { headers: { host: 'p9m.example.com', cookie: cookie(ANN) } }))
    expect(await res.text()).not.toContain('555')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
    expect(await shows(`${cookie(ANN)}; ${note}`)).toBe(false)
  })
})

describe('Back up now', () => {
  it('is begun, also with backups off for that sandbox', async () => {
    make('p9m-shop', ANN, { enabled: false })
    expect(await told(NOW)).toContain('backed up')
    expect(scheduler.backUpNow.mock.calls).toEqual([['p9m-shop']])
  })
  it('refused: never turned on, held, under way, being deleted', async () => {
    make('p9m-none', ANN, null)
    expect(await told({ ...NOW, sandbox: 'p9m-none' })).toContain('Turn its backups on first')
    make('p9m-shop')
    for (const job of ['stopped', 'restore'] as const) {
      run.jobOf.mockReturnValue(job)
      expect(await told(NOW)).toContain('try again when that is done')
    }
    run.jobOf.mockReturnValue(null)
    await whileRemoving('p9m-shop', async () => { expect(await told(NOW)).toContain('being deleted') })
    holdSandbox('p9m-shop', 'backup', true)
    expect(await told(NOW)).toContain('being backed up')
    expect(part(await text(), 'p9m-shop')).toContain('Being backed up')
    make('p9m-held')
    failRestore('p9m-held')
    expect(await told({ ...NOW, sandbox: 'p9m-held' })).toContain('restore')
    expect(begun()).toEqual([0, 0])
  })
  it('already asked for: that is said', async () => {
    make('p9m-shop')
    scheduler.backUpNow.mockReturnValue('already')
    expect(await told(NOW)).toContain('being backed up')
  })
})

describe('Restore', () => {
  beforeEach(() => make('p9m-shop'))

  it('in place: with its name typed', async () => {
    expect(await told(IN_PLACE)).toContain('shop')
    expect(scheduler.queueRestore).toHaveBeenCalledWith('p9m-shop', expect.any(Function))
    expect(restore.restoreInPlace).not.toHaveBeenCalled() // only in its turn
    await scheduler.queueRestore.mock.calls[0][1]()
    expect(restore.restoreInPlace.mock.calls).toEqual([['p9m-shop', backupState('p9m-shop')!.backupId, snap(7)]])
    await told({ ...IN_PLACE, name: ' p9m-shop ' })
    expect(begun()).toEqual([0, 2])
  })
  it.each(['', 'sho', 'SHOP', 'p9m-', 'shop2'])('in place, with %j typed: refused', async name => {
    expect(await told({ ...IN_PLACE, name })).toContain('Type its name, shop,')
    expect(begun()).toEqual([0, 0])
  })
  it("as new: its owner's", async () => {
    expect(await told(NEW)).toContain('shop2')
    expect(scheduler.queueRestore).toHaveBeenCalledWith('p9m-shop2', expect.any(Function))
    expect(restore.runRestoreAsNew).not.toHaveBeenCalled()
    await scheduler.queueRestore.mock.calls[0][1]()
    expect(restore.runRestoreAsNew.mock.calls).toEqual([[expect.objectContaining({ backupId: backupState('p9m-shop')!.backupId, entryId: snap(7), raw: 'shop2', name: 'p9m-shop2', owner: ANN })]])
  })
  it('of a deleted one whose name is in use: the old name is not offered', async () => {
    deleted()
    make('p9m-gone', BOB)
    const html = part(await text(), 'p9m-gone')
    expect(html).toContain('name="how" value="new"')
    expect(html).not.toContain('name="old"')
  })
  it.each(['shop2', 'Shop', 'shop', '../x'])('as new, with a name sent all the same (%j): refused, nothing made', async name => {
    expect(await told({ ...NEW, name })).toContain('the server names the new sandbox')
    expect(begun()).toEqual([0, 0])
  })
  it('as new: the form asks for no name; of a deleted one it offers the old name as a choice', async () => {
    deleted()
    const html = await text()
    const forms = (box: string) => [...part(html, box).matchAll(/<form [^>]*>.*?<\/form>/gs)].map(m => m[0]).filter(f => f.includes('name="how" value="new"'))
    expect(forms('p9m-shop').length).toBeGreaterThan(0)
    for (const f of forms('p9m-shop')) { expect(f).not.toContain('name="name"'); expect(f).not.toContain('name="old"') }
    expect(forms('p9m-gone').length).toBeGreaterThan(0)
    for (const f of forms('p9m-gone')) {
      expect(f).not.toContain('name="name"')
      expect(f).toContain('<input type="checkbox" name="old" value="1">')
      expect(f).toContain('Under its old name, <b>gone</b>')
    }
  })
  it('of a deleted one: as new only', async () => {
    deleted()
    const form = { deleted: 'old-id', do: 'restore', entry: snap(4), how: 'new' }
    drawn.name.mockReturnValue('again')
    expect(await told(form)).toContain('again')
    await scheduler.queueRestore.mock.calls[0][1]()
    expect(restore.runRestoreAsNew.mock.calls).toEqual([[expect.objectContaining({ backupId: 'old-id', entryId: snap(4), raw: 'again', owner: ANN })]])
    for (const name of ['gone', '']) expect(await told({ ...form, how: 'in_place', name })).toContain('was deleted')
    expect(await told({ ...form, old: 'gone' })).toContain('form')
    expect(await told({ ...form, entry: snap(8) })).toContain('no longer there')
    expect(await told({ ...form, how: 'other' })).toContain('form')
    expect(begun()).toEqual([0, 1])
  })
  it('of a deleted one, under its old name when chosen', async () => {
    deleted()
    expect(await told({ deleted: 'old-id', do: 'restore', entry: snap(4), how: 'new', old: '1' })).toContain('gone')
    await scheduler.queueRestore.mock.calls[0][1]()
    expect(restore.runRestoreAsNew.mock.calls).toEqual([[expect.objectContaining({ raw: 'gone', name: 'p9m-gone', owner: ANN })]])
  })
  it('while it is held, or something is done with it: nothing changes', async () => {
    const refused = async (why: string) => { for (const f of [NEW, IN_PLACE]) expect(await told(f)).toContain(why) }
    run.jobOf.mockReturnValue('stopped'); await refused('being backed up')
    run.jobOf.mockReturnValue('restore'); await refused('being restored')
    run.jobOf.mockReturnValue(null)
    scheduler.askedOf.mockReturnValue('backup'); await refused('being backed up')
    scheduler.askedOf.mockReturnValue('restore'); await refused('being restored')
    scheduler.askedOf.mockReturnValue(null)
    holdSandbox('p9m-shop', 'backup', true)
    const hold = () => fs.readFileSync(path.join(dirOf('p9m-shop'), 'hold.json'), 'utf8'), before = [hold(), backupState('p9m-shop')]
    await refused('being backed up')
    expect([hold(), backupState('p9m-shop')]).toEqual(before)
    expect(begun()).toEqual([0, 0])
  })
  it('during an upload ahead it may', async () => {
    run.jobOf.mockImplementation(name => name === 'p9m-shop' ? 'ahead' : null)
    await told(IN_PLACE); await told(NEW)
    expect(begun()).toEqual([0, 2])
  })
  it('after one that failed it may again, either way', async () => {
    failRestore('p9m-shop')
    await told(IN_PLACE); await told(NEW)
    expect(begun()).toEqual([0, 2])
  })
  it('while it is being deleted: refused', async () => {
    await whileRemoving('p9m-shop', async () => { for (const f of [NEW, IN_PLACE]) expect(await told(f)).toContain('being deleted') })
    expect(begun()).toEqual([0, 0])
  })
  it('as new, with a name that another restore waits for: refused', async () => {
    scheduler.askedOf.mockImplementation(name => name === 'p9m-shop2' ? 'restore' : null)
    expect(await told(NEW)).toContain('No free sandbox name')
    expect(begun()).toEqual([0, 0])
    scheduler.askedOf.mockReturnValue(null)
    scheduler.queueRestore.mockReturnValue('already')
    expect(await told(NEW)).toContain('try again')
    expect(part(await text(), 'p9m-shop')).not.toContain('Being restored as')
  })
  it('of a sandbox without backups: not there', async () => {
    make('p9m-none', ANN, null)
    expect(await told({ ...NEW, sandbox: 'p9m-none' })).toContain('no longer there')
    expect(begun()).toEqual([0, 0])
  })
})
