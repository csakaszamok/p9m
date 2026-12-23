import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => []) }))
vi.mock('../../../services/project', () => ({ listProjectVolumes: vi.fn(async () => []) }))
// A write that fails once, when a test says so
const disk = vi.hoisted(() => ({ fail: false }))
vi.mock('../../../services/atomicWrite', async orig => {
  const real = await orig<typeof import('../../../services/atomicWrite')>()
  return { ...real, writeFileDurable: vi.fn((...a: Parameters<typeof real.writeFileDurable>) => { if (disk.fail) { disk.fail = false; throw new Error('disk full') } return real.writeFileDurable(...a) }) }
})
const N = await import('../../../services/executor/nameOwners')
const { listManagedContainers } = await import('../../../services/docker')
const { listProjectVolumes } = await import('../../../services/project')
const { creatingDone, markCreating } = await import('../../../services/executor/busy')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const ALICE = 'alice@x.test', BOB = 'bob@x.test'
const OTHERS = { code: 'NAME_OWNED', status: 409, message: "this name belongs to another user's removed sandbox: choose another, or ask the admin to free it" }
const tops: string[] = []
let top = ''
const file = () => path.join(top, 'executor', 'name-owners.json')
const saved = () => JSON.parse(fs.readFileSync(file(), 'utf8')).names as Record<string, { owner: string | null; removedAt?: string }>
const repo = (raw: string) => path.join(top, 'registry', 'docker', 'registry', 'v2', 'repositories', raw)
const push = (raw: string, app = 'app') => { fs.mkdirSync(path.join(repo(raw), app, '_manifests', 'tags', '1'), { recursive: true }) }
function sandbox(raw: string, owner: string) {
  const dir = path.join(top, 'sandboxes', owner, `p9m-${raw}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${JSON.stringify(owner)}\n`)
  forgetSandboxDir()
  return () => { fs.rmSync(dir, { recursive: true }); forgetSandboxDir() }
}
function archive(raw: string, owner: string, manifest: unknown = { name: `p9m-${raw}`, owner }, day = '01') {
  const dir = path.join(top, 'archive', owner, `p9m-${raw}-2026-10-${day}T10-20-30-400Z`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
}
const deleted = (list: unknown) => fs.writeFileSync(path.join(top, 'deleted.json'), typeof list === 'string' ? list : JSON.stringify(list))
const kept = (raw: string, owner: string) => ({ backupId: 'b1', name: `p9m-${raw}`, owner, runtime: 'sysbox', deletedAt: '2026-10-02T00:00:00.000Z', backups: [] })
/** What a create of that name by that user would get */
const may = (raw: string, owner: string) => { try { N.refuseOthersName(raw, owner); return 'yes' } catch (err) { return (err as { code?: string }).code ?? (err as Error).message } }

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-names-'))
  tops.push(top)
  fs.mkdirSync(path.join(top, 'registry'))
  vi.stubEnv('EXECUTOR_DATA_DIR', path.join(top, 'executor'))
  vi.stubEnv('SANDBOXES_DIR', path.join(top, 'sandboxes'))
  vi.stubEnv('ARCHIVE_DIR', path.join(top, 'archive'))
  vi.stubEnv('BACKUPS_DELETED_FILE', path.join(top, 'deleted.json'))
  vi.stubEnv('REGISTRY_DATA_DIR', path.join(top, 'registry'))
  vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@x.test')
  forgetSandboxDir()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); disk.fail = false })
afterAll(() => { for (const t of tops) fs.rmSync(t, { recursive: true, force: true }) })
const quiet = () => ({ warn: vi.spyOn(console, 'warn').mockImplementation(() => {}), error: vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('whose a name is', () => {
  it("is on the disk before anything is made, and stays the first user's after the removal: nobody else gets it, the admin neither", () => {
    N.startNameOwners()
    N.claimName('shop', ALICE)
    expect(saved()).toEqual({ shop: { owner: ALICE } })
    N.nameRemoved('shop', ALICE)
    expect(saved()).toEqual({ shop: { owner: ALICE, removedAt: expect.any(String) } })
    for (const other of [BOB, 'admin', 'boss@x.test']) expect(() => N.claimName('shop', other)).toThrow(expect.objectContaining(OTHERS))
    // Also after a restart
    N.startNameOwners()
    expect([may('shop', BOB), may('shop', ALICE), may('free', BOB)]).toEqual(['NAME_OWNED', 'yes', 'yes'])
    N.claimName('shop', ALICE)
    expect(saved()).toEqual({ shop: { owner: ALICE } })
  })
  it("every admin's names are the admin's", () => {
    N.startNameOwners()
    N.claimName('tools', 'boss@x.test')
    N.nameRemoved('tools', 'admin')
    expect([may('tools', 'admin'), may('tools', ALICE)]).toEqual(['yes', 'NAME_OWNED'])
  })
  it("its removed sandbox was another's than the file says: nobody's; not known whose it was: as the file says", () => {
    N.startNameOwners()
    N.claimName('shop', ALICE); N.nameRemoved('shop', BOB)
    N.claimName('mine', ALICE); N.nameRemoved('mine', ALICE)
    N.claimName('torn', ALICE); N.nameRemoved('torn', null)
    N.nameRemoved('byhand', BOB)
    expect(Object.fromEntries(Object.entries(saved()).map(([k, e]) => [k, e.owner]))).toEqual({ shop: null, mine: ALICE, torn: ALICE, byhand: BOB })
    expect([may('shop', ALICE), may('shop', BOB)]).toEqual(['NAME_OWNED', 'NAME_OWNED'])
  })
  it('a create given up before anything was made leaves the name as it was', () => {
    N.startNameOwners()
    N.claimName('shop', ALICE)()
    expect(may('shop', BOB)).toBe('yes')
    N.claimName('shop', ALICE); N.nameRemoved('shop', ALICE)
    const before = saved()
    N.claimName('shop', ALICE)()
    expect(saved()).toEqual(before)
  })
  it('a name that cannot be written down is not given', () => {
    N.startNameOwners()
    disk.fail = true
    expect(() => N.claimName('shop', ALICE)).toThrow('disk full')
    expect(may('shop', BOB)).toBe('yes')
  })
  it("images nobody is known to own are somebody else's, for everybody; also those pushed later", () => {
    push('base')
    N.startNameOwners()
    push('later')
    for (const who of [ALICE, 'admin']) expect([may('base', who), may('later', who)]).toEqual(['NAME_OWNED', 'NAME_OWNED'])
  })
  it("without the registry's storage no name is given that might have images", () => {
    const { error } = quiet()
    N.startNameOwners()
    N.claimName('shop', ALICE)
    vi.stubEnv('REGISTRY_DATA_DIR', path.join(top, 'nowhere'))
    expect(may('new', BOB)).toMatch(/cannot tell now whether there are images/)
    expect(may('shop', ALICE)).toBe('yes')
    expect(error.mock.calls.flat().join()).toMatch(/registry_data in docker-compose\.yml/)
  })
})

describe('the first start', () => {
  it("writes down today's sandboxes, and the removed ones as the archives and the list of deleted ones say", () => {
    sandbox('live', ALICE)
    archive('old', ALICE)
    deleted([kept('gone', BOB)])
    N.startNameOwners()
    expect(saved()).toEqual({ live: { owner: ALICE }, old: { owner: ALICE, removedAt: '2026-10-01T10:20:30.400Z' }, gone: { owner: BOB, removedAt: '2026-10-02T00:00:00.000Z' } })
  })
  it("a removed one whose records do not say one user is nobody's to take", () => {
    archive('two', ALICE); archive('two', BOB, undefined, '02')
    archive('torn', ALICE, '{"owner"')
    archive('dollar', 'a__b@x.test', { owner: 'a$$b@x.test' })
    archive('half', 'admin', { owner: 'admin', leftover: true })
    // That record cannot say who, the other does
    archive('known', ALICE); archive('known', 'admin', { owner: 'admin', leftover: true }, '02')
    N.startNameOwners()
    expect(Object.fromEntries(Object.entries(saved()).map(([n, e]) => [n, e.owner]))).toEqual({ two: null, torn: null, dollar: null, half: null, known: ALICE })
    for (const n of ['two', 'torn', 'dollar', 'half']) expect([may(n, ALICE), may(n, BOB), may(n, 'admin')], n).toEqual(['NAME_OWNED', 'NAME_OWNED', 'NAME_OWNED'])
  })
  it("a sandbox that has another user's old name keeps it, and the log names it", () => {
    const { warn } = quiet()
    archive('shop', ALICE)
    sandbox('shop', BOB)
    N.startNameOwners()
    expect(saved()).toEqual({ shop: { owner: BOB } })
    expect(warn.mock.calls.flat().join()).toMatch(/another user's removed sandbox had before: shop/)
  })
})

describe('the file', () => {
  it.each([['broken', '{"names":'], ['of another shape', '{"built":"2026-10-01T00:00:00Z","names":{"old":{"owner":7}}}'], ['missing', null]])('%s: said in the log, and built again', (_what, text) => {
    const { error } = quiet()
    const log = vi.mocked(console.log)
    archive('old', ALICE)
    N.startNameOwners()
    if (text === null) fs.rmSync(file()); else fs.writeFileSync(file(), text)
    log.mockClear()
    N.startNameOwners()
    expect(saved()).toMatchObject({ old: { owner: ALICE } })
    expect(may('old', BOB)).toBe('NAME_OWNED')
    expect(log.mock.calls.flat().join()).toMatch(/writing down whose/)
    if (text === null) return
    expect(error.mock.calls.flat().join()).toMatch(/name-owners\.json is damaged/)
    expect(fs.readFileSync(`${file()}.damaged`, 'utf8')).toBe(text)
  })
  it('while it cannot be built again no name is free; it is tried again at the next create', () => {
    quiet()
    deleted('{')
    N.startNameOwners()
    expect(may('new', BOB)).toMatch(/cannot tell now whether this name was somebody else's/)
    expect(fs.existsSync(file())).toBe(false)
    deleted([])
    expect(may('new', BOB)).toBe('yes')
  })
  it('one put back by hand and a removal cut short are put right at the next start', () => {
    N.startNameOwners()
    N.claimName('back', ALICE); N.nameRemoved('back', ALICE)
    N.claimName('cut', ALICE)
    sandbox('back', ALICE); sandbox('byhand', BOB)
    N.startNameOwners()
    expect(saved()).toEqual({ back: { owner: ALICE }, byhand: { owner: BOB }, cut: { owner: ALICE, removedAt: expect.any(String) } })
  })
})

describe('the admin frees a name', () => {
  const later = () => { vi.useFakeTimers({ now: Date.now() + N.PUSH_MS + 1000, toFake: ['Date'] }) }
  function removed(raw: string) {
    N.startNameOwners()
    N.claimName(raw, ALICE)
    push(raw); push(raw, 'other')
    N.nameRemoved(raw, ALICE)
  }
  it("its images go first, then it is anybody's; another's images stay", async () => {
    removed('shop'); push('shop-2')
    expect(N.removedNames()).toEqual([{ name: 'shop', owner: ALICE, removed_at: expect.any(String), images: true }, { name: 'shop-2', owner: null, images: true }])
    later()
    await N.clearName('shop')
    expect([fs.existsSync(repo('shop')), fs.existsSync(repo('shop-2'))]).toEqual([false, true])
    // Until the second step
    expect(may('shop', BOB)).toBe('NAME_OWNED')
    N.forgetName('shop')
    expect(may('shop', BOB)).toBe('yes')
    expect(N.removedNames().map(n => n.name)).toEqual(['shop-2'])
    // One nobody is known to have had, too
    await N.clearName('shop-2'); N.forgetName('shop-2')
    expect(may('shop-2', BOB)).toBe('yes')
  })
  it('not while a push token given before the removal may still be good', async () => {
    removed('shop')
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/try again in 6 min/) })
    expect(() => N.forgetName('shop')).toThrow()
    expect(fs.existsSync(repo('shop'))).toBe(true)
  })
  it('nor when the time of the removal could not be written', async () => {
    const { error } = quiet()
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    N.startNameOwners()
    N.claimName('shop', ALICE); push('shop')
    vi.setSystemTime(Date.now() + 3600_000)
    disk.fail = true
    N.nameRemoved('shop', ALICE)
    expect(error.mock.calls.flat().join()).toMatch(/shop.*disk full/)
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/try again in 6 min/) })
  })
  it('not while there is a sandbox of that name, one is being made, or something of it is left in Docker', async () => {
    removed('shop'); later()
    const gone = sandbox('shop', ALICE)
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/delete it first/) })
    expect(N.removedNames()).toEqual([])
    gone()
    markCreating('p9m-shop')
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409 })
    creatingDone('p9m-shop')
    vi.mocked(listManagedContainers).mockResolvedValueOnce([{ name: 'p9m-shop' }] as never)
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/containers or volumes/) })
    vi.mocked(listProjectVolumes).mockResolvedValueOnce(['p9m-shop_docker_data'])
    await expect(N.clearName('shop')).rejects.toMatchObject({ status: 409 })
    expect(fs.existsSync(repo('shop'))).toBe(true)
    expect(may('shop', BOB)).toBe('NAME_OWNED')
  })
  it('images that could not be deleted, or came since: the name is not forgotten', async () => {
    removed('shop'); later()
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('EIO'))
    await expect(N.clearName('shop')).rejects.toThrow('EIO')
    rm.mockRestore()
    expect(() => N.forgetName('shop')).toThrow(/there are images/)
    expect(may('shop', BOB)).toBe('NAME_OWNED')
    // Its owner may make it again after either
    expect(may('shop', ALICE)).toBe('yes')
  })
  it('one nobody had: 404', async () => {
    N.startNameOwners()
    await expect(N.clearName('nobody')).rejects.toMatchObject({ status: 404 })
  })
})
