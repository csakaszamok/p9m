import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetSandboxDir, ownerDirName } from '../../../services/sandboxPaths'
import { _resetOwnerStorage, countStorage, ownersStorage, userDisk, type StorageParts } from '../../../services/executor/ownerStorage'

// What docker-filter says that the kernel counted; null: it has not answered since the start
const kernel = vi.hoisted(() => ({ disks: null as unknown }))
vi.mock('../../../services/hardDisk', async orig => ({ ...await orig<object>(), hardDisks: async () => kernel.disks }))

const G = 1024 ** 3

beforeEach(() => { _resetOwnerStorage(); vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('USER_DISK', () => {
  it.each([[undefined, 100 * G], ['', 100 * G], ['50g', 50 * G], ['0', null]])('%s', (v, bytes) =>
    expect(userDisk({ USER_DISK: v })).toEqual({ bytes, warnings: [] }))
  it('a wrong one is the default, with a warning', () =>
    expect(userDisk({ USER_DISK: 'lots' })).toEqual({ bytes: 100 * G, warnings: [expect.stringContaining('USER_DISK=lots is not a size')] }))
})

const parts = (o: Partial<StorageParts> = {}): StorageParts => ({
  sandboxes: async () => [{ raw: 'a', owner: 'ann@x', used: 5 }, { raw: 'b', owner: 'ann@x', used: 7 }, { raw: 'c', owner: 'bob@x', used: 1 }],
  images: async raw => ({ a: 10, b: 0, c: 0, old: 100, older: 200, left: 50 })[raw]!,
  removed: async () => [{ raw: 'old', owner: 'ann@x', until: '2027-01-10T00:00:00.000Z' }, { raw: 'older', owner: 'ann@x', until: '2027-01-21T00:00:00.000Z' }, { raw: 'left', owner: 'cat@x', until: null }],
  archives: async () => [{ owner: 'ann@x', size: 1000 }],
  ...o,
})
const no = async () => { throw new Error('no disk') }

describe('what each owner has', () => {
  it('adds up all four, each to its owner; one with only images left too', async () => {
    expect(await countStorage(parts())).toEqual({
      'ann@x': { used: 1322, sandboxes: 12, images: 10, removed_images: 300, removed_images_until: '2027-01-21T00:00:00.000Z', archives: 1000 },
      'bob@x': { used: 1, sandboxes: 1, images: 0, removed_images: 0, archives: 0 },
      'cat@x': { used: 50, sandboxes: 0, images: 0, removed_images: 50, archives: 0 },
    })
  })
  it('names no day when some of them do not go by themselves, whichever comes first', async () => {
    const stay = { raw: 'older', owner: 'ann@x', until: null }, goes = { raw: 'old', owner: 'ann@x', until: '2027-01-10T00:00:00.000Z' }
    for (const list of [[goes, stay], [stay, goes]]) expect((await countStorage(parts({ removed: async () => list })))['ann@x']).not.toHaveProperty('removed_images_until')
  })
  it('an owner whose name is one of an object\'s own is one like any other', async () => {
    const sandboxes = async () => [{ raw: 'a', owner: '__proto__', used: 5 }, { raw: 'b', owner: 'constructor', used: 7 }]
    const all = await countStorage(parts({ sandboxes, removed: async () => [], archives: async () => [] }))
    expect(Object.keys(all).sort()).toEqual(['__proto__', 'constructor'])
    expect(all.constructor).toMatchObject({ used: 7 })
  })
  it('what cannot be read counts as nothing, and the rest still counts', async () => {
    expect((await countStorage(parts({ images: no, archives: no })))['ann@x']).toMatchObject({ used: 12, sandboxes: 12, images: 0, removed_images: 0, archives: 0 })
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[storage]'), 'no disk')
    expect((await countStorage(parts({ sandboxes: no, removed: no })))['ann@x']).toMatchObject({ used: 1000, archives: 1000 })
  })
  it('one sandbox\'s images that cannot be read leave the others\' in', async () => {
    const images = async (raw: string) => raw === 'a' ? no() : 3
    expect((await countStorage(parts({ images })))['ann@x']).toMatchObject({ images: 3, removed_images: 6 })
  })
  it('says the same error once, and again after it had worked', async () => {
    const said = () => vi.mocked(console.error).mock.calls.length
    await countStorage(parts({ archives: no })); await countStorage(parts({ archives: no }))
    expect(said()).toBe(1)
    await countStorage(parts()); await countStorage(parts({ archives: no }))
    expect(said()).toBe(2)
  })
})

describe('while it is not known what the kernel counted (a start of the server)', () => {
  let top = ''
  beforeEach(() => {
    top = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-storage-'))
    for (const v of ['SANDBOXES_DIR', 'ARCHIVE_DIR', 'DATA_DIR']) vi.stubEnv(v, path.join(top, v))
    const dir = path.join(top, 'SANDBOXES_DIR', ownerDirName('ann@x.org'), 'p9m-abc123')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: ann@x.org\n')
    forgetSandboxDir()
  })
  afterEach(() => { fs.rmSync(top, { recursive: true, force: true }); forgetSandboxDir() })

  it('nothing is counted, not the sandboxes as 0; then what it says', async () => {
    kernel.disks = null
    expect(await ownersStorage()).toBeNull()
    // Said by hardDisk.ts, once: each open page asks again every few seconds
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('[storage] not counted')
    kernel.disks = { hard: true, why: null, at: '2026-12-29T10:00:00.000Z', sandboxes: { 'p9m-abc123': { limit: 20 * G, used: { bytes: 18 * G, files: 1 }, held: { bytes: 20 * G, files: 9 } } } }
    expect((await ownersStorage())?.owners['ann@x.org']).toMatchObject({ used: 18 * G, sandboxes: 18 * G })
  })
})

describe('the count that is asked for', () => {
  const one = (used: number) => ({ 'ann@x': { used, sandboxes: used, images: 0, removed_images: 0, archives: 0 } })
  const never = () => new Promise<never>(() => {})
  let at = 0
  const now = () => at
  beforeEach(() => { at = Date.parse('2026-12-29T10:00:00.000Z'); vi.stubEnv('USER_DISK', '50g') })

  it('is made once a minute at the most, however many ask', async () => {
    const count = vi.fn(async () => one(1))
    const [a, b] = await Promise.all([ownersStorage(count, now), ownersStorage(count, now)])
    expect(a).toEqual({ at: '2026-12-29T10:00:00.000Z', limit: 50 * G, owners: one(1) })
    expect(b).toEqual(a)
    at += 59_000
    expect(await ownersStorage(count, now)).toEqual(a)
    expect(count).toHaveBeenCalledTimes(1)
    count.mockResolvedValue(one(2))
    at += 2000
    expect(await ownersStorage(count, now)).toMatchObject({ at: '2026-12-29T10:01:01.000Z', owners: one(2) })
    expect(count).toHaveBeenCalledTimes(2)
  })
  it('the minute is from its end: a slow one does not start again at once', async () => {
    vi.useFakeTimers()
    let done = (_: ReturnType<typeof one>) => {}
    const count = vi.fn(() => new Promise<ReturnType<typeof one>>(resolve => { done = resolve }))
    const first = ownersStorage(count, now)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await first).toBeNull()
    at += 90_000
    done(one(1))
    await vi.advanceTimersByTimeAsync(0)
    expect(await ownersStorage(count, now)).toMatchObject({ owners: one(1) })
    expect(count).toHaveBeenCalledTimes(1)
  })
  it('is waited for one second: nothing yet the first time, then what was counted last', async () => {
    vi.useFakeTimers()
    const first = ownersStorage(never, now)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await first).toBeNull()
    _resetOwnerStorage()
    await ownersStorage(async () => one(1), now)
    at += 61_000
    const waits = ownersStorage(never, now)
    // The one that started it waits; whoever comes meanwhile gets the last at once
    expect(await ownersStorage(never, now)).toMatchObject({ at: '2026-12-29T10:00:00.000Z', owners: one(1) })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await waits).toMatchObject({ at: '2026-12-29T10:00:00.000Z', owners: one(1) })
  })
  it('one that fails gives the last, and the next one that asks counts again', async () => {
    expect(await ownersStorage(no, now)).toBeNull()
    expect(await ownersStorage(async () => one(1), now)).toMatchObject({ owners: one(1) })
    at += 61_000
    expect(await ownersStorage(no, now)).toMatchObject({ owners: one(1) })
    expect(await ownersStorage(async () => one(2), now)).toMatchObject({ owners: one(2) })
  })
})
