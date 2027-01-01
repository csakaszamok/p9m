import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Principal } from '../../../services/principal'

vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => []) }))
vi.mock('../../../services/project', () => ({ listProjectVolumes: vi.fn(async () => []) }))
const half = vi.hoisted(() => ({ names: [] as string[] }))
vi.mock('../../../services/executor/systemBase', () => ({ wasArchived: (n: string) => half.names.includes(n) }))
const restoring = vi.hoisted(() => ({ ids: [] as string[] }))
vi.mock('../../../services/backup/restoreJobs', async orig => ({ ...await orig<object>(), restoringFrom: (id: string) => restoring.ids.includes(id) }))

const audit = vi.hoisted(() => ({ events: [] as Record<string, unknown>[] }))
vi.mock('../../../services/audit/index', async orig => ({ ...await orig<object>(), recordEvent: async (e: Record<string, unknown>) => { audit.events.push(e); return null } }))

const { archiveSizes, listArchives, deleteArchive, deleteOldArchives } = await import('../../../services/executor/archives')
const { archivedOwners, forgetArchivedOwners } = await import('../../../services/executor/archived')
const names = await import('../../../services/executor/nameOwners')
const { beginRemoval } = await import('../../../services/executor/removals')
const { deletedSandboxes, keptSandboxes } = await import('../../../services/backup/state')
const { expired } = await import('../../../services/backup/upkeep')
const { sourceOf } = await import('../../../services/backup/access')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const ANN = 'ann@x.test', BOB = 'bob@x.test'
const ann: Principal = { sub: ANN, role: 'user', via: 'session' }, bob: Principal = { sub: BOB, role: 'user', via: 'session' }
const admin: Principal = { sub: 'admin', role: 'admin', via: 'session' }
const HOUR = 3_600_000
const tops: string[] = []
let top = ''
/** Hours ago, as an archive's folder says it */
const ago = (h: number) => new Date(Date.now() - h * HOUR)
const idOf = (raw: string, at: Date) => `p9m-${raw}-${at.toISOString().replace(/[:.]/g, '-')}`
function archive(raw: string, owner: string, hours = 5, manifest: object = {}, config = true): string {
  const at = ago(hours), id = idOf(raw, at), dir = path.join(top, 'archive', owner, id)
  fs.mkdirSync(path.join(dir, 'volumes'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'volumes', 'data.tar.gz'), 'x'.repeat(5000))
  if (config) { fs.mkdirSync(path.join(dir, 'config')); fs.writeFileSync(path.join(dir, 'config', 'docker-compose.yml'), 'services: {}\n') }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: `p9m-${raw}`, owner, archived_at: at.toISOString(), ...manifest }))
  forgetArchivedOwners()
  return id
}
const there = (owner: string, id: string) => fs.existsSync(path.join(top, 'archive', owner, id))
const repo = (raw: string) => path.join(top, 'registry', 'docker', 'registry', 'v2', 'repositories', raw)
/** Its images, and the name as the executor wrote it down at the delete, hours ago */
function images(raw: string, owner: string, hours = 5) {
  fs.mkdirSync(path.join(repo(raw), 'app'), { recursive: true })
  const file = path.join(top, 'executor', 'name-owners.json')
  const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).names : {}
  fs.writeFileSync(file, JSON.stringify({ built: ago(1000).toISOString(), names: { ...before, [raw]: { owner, removedAt: ago(hours).toISOString() } } }))
  names.startNameOwners()
}
const entry = { id: 'e1', at: ago(9).toISOString(), stoppedMs: null }
/** archive: the folder's name of the archive from the same delete */
const kept = (backupId: string, raw: string, owner: string, archive?: string, hours = 4) => ({ backupId, archive, name: `p9m-${raw}`, owner, runtime: 'gvisor', deletedAt: ago(hours).toISOString(), backups: [entry, { ...entry, id: 'e2' }] })
const backups = (...list: object[]) => fs.writeFileSync(path.join(top, 'deleted.json'), JSON.stringify(list))
const said = (p: Promise<unknown>) => p.then(() => 'done', (e: Error & { status?: number }) => `${e.status} ${e.message}`)

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-archives-'))
  tops.push(top)
  for (const d of ['registry', 'executor', 'sandboxes', 'archive']) fs.mkdirSync(path.join(top, d))
  vi.stubEnv('EXECUTOR_DATA_DIR', path.join(top, 'executor'))
  vi.stubEnv('SANDBOXES_DIR', path.join(top, 'sandboxes'))
  vi.stubEnv('ARCHIVE_DIR', path.join(top, 'archive'))
  vi.stubEnv('BACKUPS_DELETED_FILE', path.join(top, 'deleted.json'))
  vi.stubEnv('REGISTRY_DATA_DIR', path.join(top, 'registry'))
  vi.stubEnv('BACKUP_REPOSITORY', '/backups')
  vi.stubEnv('BACKUP_PASSWORD', 'test-only')
  half.names = []; restoring.ids = []; audit.events = []
  forgetSandboxDir(); forgetArchivedOwners()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  names.startNameOwners()
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
afterAll(() => { for (const t of tops) fs.rmSync(t, { recursive: true, force: true }) })

describe('what the archives take', () => {
  it('each with its owner, what cannot be read left out', async () => {
    archive('shop', ANN); archive('blog', BOB)
    const lost = archive('lost', BOB)
    const real = fs.promises.readdir.bind(fs.promises) as (...a: unknown[]) => Promise<never>
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((dir: string, ...a: unknown[]) => String(dir).includes(lost) ? Promise.reject(new Error('EACCES')) : real(dir, ...a)) as never)
    const sizes = await archiveSizes()
    expect(sizes.map(s => s.owner).sort()).toEqual([ANN, BOB])
    for (const s of sizes) expect(s.size).toBeGreaterThan(5000)
  })
})

describe('the list of archives', () => {
  it('each user has their own, the newest first; the admin everyone\'s; a token for one sandbox none', async () => {
    const old = archive('shop', ANN, 50), late = archive('blog', ANN, 2, { template: 'empty', runtime: 'gvisor' }), bobs = archive('shop', BOB, 3)
    const list = await listArchives(ann)
    expect(list.map(a => a.id)).toEqual([late, old])
    expect(list[0]).toEqual({ id: late, name: 'p9m-blog', owner: ANN, archived_at: expect.any(String), size: expect.any(Number), template: 'empty', runtime: 'gvisor', images: false, backups: 0 })
    expect(Date.parse(list[0].archived_at)).toBe(Date.parse(JSON.parse(fs.readFileSync(path.join(top, 'archive', ANN, late, 'manifest.json'), 'utf8')).archived_at))
    expect(list[0].size).toBeGreaterThan(5000)
    expect((await listArchives(bob)).map(a => a.id)).toEqual([bobs])
    expect((await listArchives(admin)).map(a => a.id)).toEqual([late, bobs, old])
    for (const limited of [{ sandbox: 'p9m-shop' }, { creator: ['p9m-shop'] }]) {
      expect(await listArchives({ ...ann, via: 'token', ...limited })).toEqual([])
      expect(await listArchives({ ...admin, via: 'token', ...limited })).toEqual([])
    }
  })
  it('with the title it had', async () => {
    const id = archive('shop', ANN)
    fs.writeFileSync(path.join(top, 'archive', ANN, id, 'config', 'title.json'), '{"title":"Webshop"}')
    archive('blog', ANN)
    expect((await listArchives(ann)).map(a => a.title).sort()).toEqual(['Webshop', undefined])
  })
  it('what was left of a half-deleted one is there too, and counted; a save of orphan volumes and a link are not', async () => {
    const left = archive('gone', 'admin', 5, { leftover: true }, false)
    archive('loose', 'admin', 5, {}, false)
    fs.mkdirSync(path.join(top, 'elsewhere'))
    fs.writeFileSync(path.join(top, 'elsewhere', 'manifest.json'), '{}')
    fs.mkdirSync(path.join(top, 'elsewhere', 'config'))
    try { fs.symlinkSync(path.join(top, 'elsewhere'), path.join(top, 'archive', 'admin', 'p9m-link'), 'junction') } catch { /* no links here */ }
    expect((await listArchives(admin)).map(a => [a.id, a.leftover])).toEqual([[left, true]])
    expect(await archivedOwners()).toEqual(['admin'])
  })
  it("an address with $$, from before 0.26, may be either of two users': the admin's alone", async () => {
    archive('shop', 'a$$b@x.test')
    expect(await listArchives({ ...ann, sub: 'a$$b@x.test' })).toEqual([])
    expect(await listArchives(admin)).toHaveLength(1)
  })
  it('one whose delete did not finish at once, and the next of that name: each may have what the other lacks', async () => {
    const before = archive('shop', ANN, 90), first = archive('shop', ANN, 50), second = archive('shop', ANN, 49), later = archive('shop', ANN, 5)
    archive('shop', BOB, 48); archive('blog', ANN, 48)
    fs.writeFileSync(path.join(top, 'archive', ANN, first, 'not-all-removed'), '')
    forgetArchivedOwners()
    expect((await listArchives(admin)).filter(a => a.parts).map(a => a.id)).toEqual([second, first])
    expect((await listArchives(ann)).map(a => a.id)).toEqual(expect.arrayContaining([before, later]))
  })
  it('says what else is left: its images, and the backups kept from the same delete', async () => {
    const first = archive('shop', ANN, 50), second = archive('shop', ANN, 5)
    images('shop', ANN)
    backups(kept('b1', 'shop', ANN, first), kept('b2', 'shop', BOB, second), kept('b3', 'shop', ANN))
    const by = async (id: string) => { const a = (await listArchives(ann)).find(x => x.id === id)!; return [a.images, a.backups] }
    expect([await by(first), await by(second)]).toEqual([[true, 2], [true, 0]])
    // Backups are off: their storage is out of reach
    vi.stubEnv('BACKUP_REPOSITORY', '')
    expect(await by(first)).toEqual([true, 0])
  })
  it("another's name: its images are not this owner's", async () => {
    archive('shop', ANN)
    images('shop', BOB)
    expect((await listArchives(ann))[0].images).toBe(false)
  })
})

describe('deleting an archive for good', () => {
  it('its owner, with the name typed in; the other archives, the images and the backups stay', async () => {
    const id = archive('shop', ANN, 5), other = archive('shop', ANN, 50)
    images('shop', ANN)
    backups(kept('b1', 'shop', ANN, id))
    expect(await deleteArchive(ann, { id, typed: ' shop ' })).toEqual({ name: 'p9m-shop', owner: ANN, size: expect.any(Number), images: false, backups: 0 })
    expect([there(ANN, id), there(ANN, other), fs.existsSync(repo('shop')), keptSandboxes().length]).toEqual([false, true, true, 1])
    // Kept on purpose: never offered with another archive of that name
    expect((await listArchives(ann)).map(a => a.backups)).toEqual([0])
    expect(await said(deleteArchive(ann, { id: other, typed: 'shop', backups: true }))).toBe('409 its backups are no longer kept')
    // The last one: the owner's folder goes too, the archive folder stays
    await deleteArchive(ann, { id: other, typed: 'p9m-shop' })
    expect([fs.existsSync(path.join(top, 'archive', ANN)), fs.existsSync(path.join(top, 'archive')), await archivedOwners()]).toEqual([false, true, []])
  })
  it("not another's, not one that is not there, no path", async () => {
    const id = archive('shop', ANN)
    for (const [p, i] of [[bob, id], [ann, idOf('shop', ago(900))], [admin, `${ANN}/${id}`], [admin, '..'], [admin, '.'], [admin, ANN]] as const) {
      expect(await said(deleteArchive(p, { id: i, typed: 'shop' })), i).toBe('404 there is no such archive')
    }
    expect(there(ANN, id)).toBe(true)
    await deleteArchive(admin, { id, typed: 'shop' })
    expect(there(ANN, id)).toBe(false)
  })
  it('never with an access token, the admin\'s neither; with ADMIN_TOKEN yes', async () => {
    const id = archive('shop', ANN)
    for (const p of [ann, admin]) expect(await said(deleteArchive({ ...p, via: 'token' }, { id, typed: 'shop' }))).toMatch(/^403 an access token cannot/)
    expect(there(ANN, id)).toBe(true)
    expect(await said(deleteArchive({ ...admin, via: 'admin-token' }, { id, typed: 'shop' }))).toBe('done')
  })
  it('refused with another name typed, while the sandbox is being removed, and when it was only half removed', async () => {
    const id = archive('shop', ANN), go = (typed = 'shop') => said(deleteArchive(ann, { id, typed }))
    expect(await go('')).toBe('400 type its name, shop, to delete it for good')
    expect(await go('Shop')).toMatch(/^400/)
    half.names = ['p9m-shop']
    expect(await go()).toMatch(/^409 not all of this sandbox/)
    half.names = []
    expect(there(ANN, id)).toBe(true)
    // A name of its own: the removals are kept for the whole file
    const going = archive('going', ANN)
    beginRemoval('p9m-going', 'i1')
    expect(await said(deleteArchive(ann, { id: going, typed: 'going' }))).toMatch(/^409 this sandbox is still being removed/)
    expect(there(ANN, going)).toBe(true)
  })
  it('not while its sandbox is still there after a delete that failed half way: what went may be only here', async () => {
    const id = archive('shop', ANN), note = path.join(top, 'archive', ANN, id, 'not-all-removed'), dir = path.join(top, 'sandboxes', ANN, 'p9m-shop')
    const go = () => said(deleteArchive(ann, { id, typed: 'shop' }))
    fs.writeFileSync(note, '')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
    forgetSandboxDir()
    expect(await go()).toMatch(/^409 some data of the sandbox of this name may be only in this archive/)
    expect(there(ANN, id)).toBe(true)
    // Deleted again: the rest is in an archive of its own
    fs.rmSync(dir, { recursive: true })
    forgetSandboxDir()
    expect(await go()).toBe('done')
  })
  it('with its images: they go, and the name stays its owner\'s', async () => {
    const id = archive('shop', ANN)
    images('shop', ANN)
    expect(await deleteArchive(ann, { id, typed: 'shop', images: true })).toMatchObject({ images: true })
    expect([there(ANN, id), fs.existsSync(repo('shop'))]).toEqual([false, false])
    expect(() => names.refuseOthersName('shop', BOB)).toThrow(/another user's/)
  })
  it('its images may still be pushed to just after the delete: refused, and nothing is gone', async () => {
    const id = archive('shop', ANN, 0.01)
    images('shop', ANN, 0.01)
    backups(kept('b1', 'shop', ANN, id, 0.005))
    expect(await said(deleteArchive(ann, { id, typed: 'shop', images: true, backups: true }))).toMatch(/^409 a push begun before/)
    expect([there(ANN, id), fs.existsSync(repo('shop')), keptSandboxes().length]).toEqual([true, true, 1])
  })
  it('with its backups: offered to nobody from then on, and due to leave the storage', async () => {
    const id = archive('shop', ANN)
    backups(kept('b1', 'shop', ANN, id), kept('b2', 'shop', BOB, id))
    expect(sourceOf('b1')).not.toBeNull()
    expect(await deleteArchive(ann, { id, typed: 'shop', backups: true })).toMatchObject({ backups: 2 })
    expect([sourceOf('b1'), keptSandboxes().map(d => d.backupId), deletedSandboxes().length]).toEqual([null, ['b2'], 2])
    expect(expired(new Date(), { keepDeletedMs: 1000 * HOUR }).map(d => d.backupId)).toEqual(['b1'])
  })
  it('not while a new sandbox is being made from one of them, nor when there are none', async () => {
    const id = archive('shop', ANN), go = () => said(deleteArchive(ann, { id, typed: 'shop', backups: true }))
    expect(await go()).toBe('409 its backups are no longer kept')
    backups(kept('b1', 'shop', ANN, id))
    restoring.ids = ['b1']
    expect(await go()).toMatch(/^409 a new sandbox is being made/)
    expect([there(ANN, id), keptSandboxes().length]).toEqual([true, 1])
  })
  it('the disk fails half way: it is still listed, and says that the images went', async () => {
    const id = archive('shop', ANN)
    images('shop', ANN)
    const real = fs.promises.rm
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (p, o) => { if (String(p).includes('volumes')) throw new Error('disk'); return real(p, o) })
    await expect(deleteArchive(ann, { id, typed: 'shop', images: true })).rejects.toMatchObject({ message: 'disk', imagesGone: true })
    vi.mocked(fs.promises.rm).mockRestore()
    expect((await listArchives(ann)).map(a => a.id)).toEqual([id])
    await deleteArchive(ann, { id, typed: 'shop' })
    expect(there(ANN, id)).toBe(false)
  })
  it('asked twice at once: once', async () => {
    const id = archive('shop', ANN), go = () => said(deleteArchive(ann, { id, typed: 'shop' }))
    expect((await Promise.all([go(), go()])).sort()).toEqual(['409 it is being deleted already', 'done'])
  })
})

describe('ARCHIVE_KEEP', () => {
  const DAY = 24 * HOUR
  const state = () => path.join(top, 'executor', 'archive-keep.json')
  const days = (n: number) => Date.now() + n * DAY
  /** Set n days ago, looked at since */
  const setFor = (n: number, keep = 30) => { vi.stubEnv('ARCHIVE_KEEP', `${keep}d`); fs.writeFileSync(state(), JSON.stringify({ keep: keep * DAY, since: days(-n), looked: Date.now() - HOUR })) }

  it('deletes those that are older, whoever they belong to, and nothing else of them', async () => {
    setFor(8)
    const old = archive('shop', ANN, 31 * 24), late = archive('blog', ANN, 29 * 24), bobs = archive('shop', BOB, 400 * 24)
    images('shop', ANN, 31 * 24)
    backups(kept('b1', 'shop', ANN, old))
    await deleteOldArchives()
    expect([there(ANN, old), there(ANN, late), there(BOB, bobs)]).toEqual([false, true, false])
    expect(fs.existsSync(repo('shop'))).toBe(true)
    expect(keptSandboxes().map(d => d.backupId)).toEqual(['b1'])
    expect(audit.events.map(e => [e.action, e.outcome, e.actor, (e.target as { owner: string }).owner]).sort()).toEqual([
      ['archive.delete', 'ok', { sub: 'system' }, ANN], ['archive.delete', 'ok', { sub: 'system' }, BOB]])
  })
  it.each(['', '0', 'off', 'forever', '90', '1.5d', '-1d', '12h', 'ninety'])('set to "%s" it deletes nothing, however old', async v => {
    vi.stubEnv('ARCHIVE_KEEP', v)
    const id = archive('shop', ANN, 9000 * 24)
    for (const n of [0, 1, 8]) await deleteOldArchives(days(n))
    expect(there(ANN, id)).toBe(true)
    expect((await listArchives(ann))[0]).not.toHaveProperty('deletes_at')
  })
  it('nothing goes for a week after it is set or changed, and the list says the day', async () => {
    vi.stubEnv('ARCHIVE_KEEP', '30d')
    const id = archive('shop', ANN, 400 * 24), young = archive('blog', ANN, 24)
    const start = Date.now()
    for (let n = 0; n <= 6; n++) await deleteOldArchives(start + n * DAY)
    expect(there(ANN, id)).toBe(true)
    vi.stubEnv('ARCHIVE_KEEP', '20d')
    for (let n = 7; n <= 13; n++) await deleteOldArchives(start + n * DAY)
    expect(there(ANN, id)).toBe(true)
    await deleteOldArchives(start + 14 * DAY)
    expect([there(ANN, id), there(ANN, young)]).toEqual([false, true])
  })
  it('the day in the list: its age, but never within the week', async () => {
    setFor(2)
    archive('shop', ANN, 400 * 24); archive('blog', ANN, 24)
    const [blog, shop] = await listArchives(ann)
    expect(Math.round((Date.parse(blog.deletes_at!) - Date.now()) / DAY)).toBe(29)
    expect(Math.round((Date.parse(shop.deletes_at!) - Date.now()) / DAY)).toBe(5)
  })
  it.each([
    ['a week without a look (off for long, or a clock that is wrong)', () => JSON.stringify({ keep: 30 * DAY, since: Date.now() - 90 * DAY, looked: Date.now() - 8 * DAY })],
    ['a time that has not been yet', () => JSON.stringify({ keep: 30 * DAY, since: Date.now() + DAY, looked: Date.now() + DAY })],
    ['a damaged file', () => '{"keep":'],
  ])('the week begins again after %s', async (_what, text) => {
    setFor(8); fs.writeFileSync(state(), text())
    const id = archive('shop', ANN, 400 * 24)
    await deleteOldArchives()
    expect(there(ANN, id)).toBe(true)
  })
  it('turned off and on again it is a week again', async () => {
    setFor(8)
    vi.stubEnv('ARCHIVE_KEEP', ''); await deleteOldArchives()
    expect(fs.existsSync(state())).toBe(false)
    vi.stubEnv('ARCHIVE_KEEP', '30d')
    const id = archive('shop', ANN, 400 * 24)
    await deleteOldArchives()
    expect(there(ANN, id)).toBe(true)
  })
  it('the first of two archives of one sandbox is kept as long as the second, which lacks what is in it', async () => {
    setFor(8)
    const first = archive('shop', ANN, 100 * 24), second = archive('shop', ANN, 24), other = archive('shop', BOB, 100 * 24)
    fs.writeFileSync(path.join(top, 'archive', ANN, first, 'not-all-removed'), '')
    const list = await listArchives(ann)
    expect(list[1].deletes_at).toBe(list[0].deletes_at)
    await deleteOldArchives()
    expect([there(ANN, first), there(ANN, second), there(BOB, other)]).toEqual([true, true, false])
    vi.stubEnv('ARCHIVE_KEEP', '1d')
    for (const n of [0, 6, 7]) await deleteOldArchives(days(n))
    expect([there(ANN, first), there(ANN, second)]).toEqual([false, false])
  })
  it('nothing goes while the folder of the sandboxes cannot be read', async () => {
    setFor(8)
    const id = archive('shop', ANN, 400 * 24)
    vi.stubEnv('SANDBOXES_DIR', path.join(top, 'nowhere'))
    await expect(deleteOldArchives()).rejects.toThrow()
    expect(there(ANN, id)).toBe(true)
  })
  it('one that Delete would refuse stays: its sandbox is there and may lack what is in it, or is not all removed', async () => {
    setFor(8)
    const a = archive('shop', ANN, 400 * 24), b = archive('blog', ANN, 400 * 24)
    fs.writeFileSync(path.join(top, 'archive', ANN, a, 'not-all-removed'), '')
    fs.mkdirSync(path.join(top, 'sandboxes', ANN, 'p9m-shop'), { recursive: true })
    fs.writeFileSync(path.join(top, 'sandboxes', ANN, 'p9m-shop', 'docker-compose.yml'), 'services: {}\n')
    forgetSandboxDir()
    half.names = ['p9m-blog']
    await deleteOldArchives()
    expect([there(ANN, a), there(ANN, b)]).toEqual([true, true])
    expect(audit.events).toEqual([])
  })
})
