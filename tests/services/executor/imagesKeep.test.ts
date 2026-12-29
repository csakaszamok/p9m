import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const docker = vi.hoisted(() => ({ left: [] as string[] }))
vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => docker.left.map(name => ({ name }))) }))
vi.mock('../../../services/project', () => ({ listProjectVolumes: vi.fn(async () => []) }))
const audit = vi.hoisted(() => ({ events: [] as Record<string, unknown>[] }))
vi.mock('../../../services/audit/index', async orig => ({ ...await orig<object>(), recordEvent: async (e: Record<string, unknown>) => { audit.events.push(e); return null } }))

const { deleteOldImages, removedWithDates } = await import('../../../services/executor/imagesKeep')
const N = await import('../../../services/executor/nameOwners')
const { listArchives } = await import('../../../services/executor/archives')
const { forgetArchivedOwners } = await import('../../../services/executor/archived')
const { goneNamespaces } = await import('../../../services/executor/registryStorage')
const { creatingDone, markCreating } = await import('../../../services/executor/busy')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const ANN = 'ann@x.test', DAY = 86_400_000
const tops: string[] = []
let top = ''
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
const at = (...p: string[]) => path.join(top, ...p)
const state = () => at('executor', 'images-keep.json')
const repo = (raw: string) => at('registry', 'docker', 'registry', 'v2', 'repositories', raw)
const push = (raw: string) => fs.mkdirSync(path.join(repo(raw), 'app'), { recursive: true })
const there = (...raws: string[]) => raws.filter(raw => fs.existsSync(repo(raw)))
/** Names of removed sandboxes with images: how many days ago each was removed (null: it is there) */
function names(list: Record<string, number | null>) {
  for (const raw of Object.keys(list)) push(raw)
  fs.writeFileSync(at('executor', 'name-owners.json'), JSON.stringify({ built: ago(1000), names: Object.fromEntries(Object.entries(list).map(([raw, d]) => [raw, { owner: ANN, ...(d === null ? {} : { removedAt: ago(d) }) }])) }))
  N.startNameOwners()
}
function sandbox(raw: string) {
  fs.mkdirSync(at('sandboxes', ANN, `p9m-${raw}`), { recursive: true })
  fs.writeFileSync(at('sandboxes', ANN, `p9m-${raw}`, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${ANN}\n`)
  forgetSandboxDir()
}
/** REGISTRY_KEEP_DELETED as it has been for n days, looked at an hour ago */
const setFor = (n: number, keep = 30) => {
  vi.stubEnv('REGISTRY_KEEP_DELETED', `${keep}d`)
  fs.writeFileSync(state(), JSON.stringify({ keep: keep * DAY, since: Date.now() - n * DAY, looked: Date.now() - 3_600_000 }))
}
const backupsOn = (keep = '30d') => { vi.stubEnv('BACKUP_REPOSITORY', '/b'); vi.stubEnv('BACKUP_PASSWORD', 'x'); vi.stubEnv('BACKUP_KEEP_DELETED', keep) }
const kept = (raw: string, days: number, more: object = {}) => ({ backupId: `b-${raw}`, name: `p9m-${raw}`, owner: ANN, runtime: 'gvisor', deletedAt: ago(days), backups: [], ...more })
const backups = (list: unknown) => fs.writeFileSync(at('deleted.json'), typeof list === 'string' ? list : JSON.stringify(list))

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-images-keep-'))
  tops.push(top)
  for (const d of ['registry', 'executor', 'sandboxes', 'archive']) fs.mkdirSync(at(d))
  vi.stubEnv('EXECUTOR_DATA_DIR', at('executor'))
  vi.stubEnv('SANDBOXES_DIR', at('sandboxes'))
  vi.stubEnv('ARCHIVE_DIR', at('archive'))
  vi.stubEnv('BACKUPS_DELETED_FILE', at('deleted.json'))
  vi.stubEnv('REGISTRY_DATA_DIR', at('registry'))
  vi.stubEnv('BACKUP_REPOSITORY', '')
  forgetSandboxDir(); forgetArchivedOwners()
  docker.left = []; audit.events = []
  for (const k of ['log', 'error', 'warn'] as const) vi.spyOn(console, k).mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
afterAll(() => { for (const t of tops) fs.rmSync(t, { recursive: true, force: true }) })

describe('REGISTRY_KEEP_DELETED', () => {
  it("deletes the images of those removed longer ago; the names stay, and so does what is a sandbox's or never was one's", async () => {
    setFor(40)
    names({ old: 31, late: 29, shop: null }); sandbox('shop'); push('base')
    await deleteOldImages()
    expect(there('old', 'late', 'shop', 'base')).toEqual(['late', 'shop', 'base'])
    expect(() => N.refuseOthersName('old', 'bob@x.test')).toThrow('belongs to another user')
    expect(audit.events).toEqual([expect.objectContaining({ action: 'registry.expired', outcome: 'ok', actor: { sub: 'system' }, target: { kind: 'sandbox', name: 'p9m-old', owner: ANN } })])
    expect(goneNamespaces(['old', 'late', 'shop', 'base'])).toEqual(['old'])
  })
  it.each([undefined, '', '0', 'off', 'forever', '30', '-1d', '12h', 'a month'])('set to %j it deletes nothing, however old', async v => {
    vi.stubEnv('REGISTRY_KEEP_DELETED', v)
    names({ old: 9000 })
    for (const n of [0, 6, 12, 40]) await deleteOldImages(Date.now() + n * DAY)
    expect(there('old')).toEqual(['old'])
    expect(removedWithDates()[0]).not.toHaveProperty('images_until')
  })
  it.each([[30, 30], [1, 7]])('set to %id, nothing goes for %i days after it is set, and the list says the day', async (keep, wait) => {
    vi.stubEnv('REGISTRY_KEEP_DELETED', `${keep}d`)
    names({ old: 400 })
    const start = Date.now()
    for (let n = 0; n < wait; n++) await deleteOldImages(start + n * DAY)
    expect(there('old')).toEqual(['old'])
    await deleteOldImages(start + wait * DAY)
    expect(there('old')).toEqual([])
    names({ other: 400 }); setFor(0, keep)
    expect(Math.round((Date.parse(removedWithDates().find(n => n.name === 'other')!.images_until!) - Date.now()) / DAY)).toBe(wait)
  })
  it('as long as its backups are kept, which can be restored under its old name', async () => {
    setFor(100); backupsOn('60d')
    names({ shop: 40, blog: 40 })
    backups([kept('shop', 40), kept('blog', 40, { forget: true })])
    expect(Math.round((Date.parse(removedWithDates().find(n => n.name === 'shop')!.images_until!) - Date.now()) / DAY)).toBe(20)
    await deleteOldImages()
    expect(there('shop', 'blog')).toEqual(['shop'])
    // Past their time, but not yet out of the storage
    vi.stubEnv('BACKUP_KEEP_DELETED', '30d')
    await deleteOldImages()
    expect(there('shop')).toEqual(['shop'])
    backups([])
    await deleteOldImages()
    expect(there('shop')).toEqual([])
  })
  it('also while backups are turned off, or when it is not known since when they are kept: then without a day', async () => {
    setFor(100)
    names({ shop: 40, blog: 40 })
    backups([kept('shop', 40), kept('blog', 40, { deletedAt: 'soon' })])
    for (const on of [false, true]) {
      if (on) backupsOn()
      await deleteOldImages()
      expect(there('shop', 'blog')).toEqual(['shop', 'blog'])
      expect(removedWithDates().map(n => [n.name, 'images_until' in n])).toEqual([['blog', false], ['shop', on]])
    }
  })
  it('nothing goes while the sandboxes, the kept backups or the registry cannot be read', async () => {
    setFor(100); backupsOn()
    names({ old: 400 })
    backups('{"half')
    await expect(deleteOldImages()).rejects.toThrow('cannot be read')
    expect(removedWithDates()[0]).not.toHaveProperty('images_until')
    backups([])
    vi.stubEnv('SANDBOXES_DIR', at('nowhere'))
    await expect(deleteOldImages()).rejects.toThrow()
    vi.stubEnv('SANDBOXES_DIR', at('sandboxes'))
    vi.stubEnv('REGISTRY_DATA_DIR', at('nowhere'))
    await expect(deleteOldImages()).rejects.toThrow("the registry's storage cannot be read")
    vi.stubEnv('REGISTRY_DATA_DIR', at('registry'))
    expect(there('old')).toEqual(['old'])
  })
  it('one that is being restored under its name, or of which something is left in Docker, stays: said once, tried again', async () => {
    setFor(100)
    names({ made: 400, left: 400 })
    markCreating('p9m-made'); docker.left = ['p9m-left']
    try { await deleteOldImages(); await deleteOldImages() } finally { creatingDone('p9m-made') }
    expect(there('made', 'left')).toEqual(['made', 'left'])
    expect(audit.events.map(e => [e.outcome, (e.target as { name: string }).name])).toEqual([['failed', 'p9m-left']])
    docker.left = []
    await deleteOldImages()
    expect(there('made', 'left')).toEqual([])
  })
  it('its archive says until when they are there', async () => {
    setFor(100)
    names({ shop: 10 })
    const dir = at('archive', ANN, `p9m-shop-${ago(10).replace(/[:.]/g, '-')}`)
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'config', 'docker-compose.yml'), 'services: {}\n')
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'p9m-shop', owner: ANN, archived_at: ago(10) }))
    forgetArchivedOwners()
    const [a] = await listArchives({ sub: ANN, role: 'user', via: 'session' })
    expect(a.images).toBe(true)
    expect(Math.round((Date.parse(a.images_until!) - Date.now()) / DAY)).toBe(20)
  })
})
