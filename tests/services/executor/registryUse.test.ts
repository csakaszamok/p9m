import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fullBy, registryLimit, registryUsage, registryUse } from '../../../services/executor/registryUse'

let dir: string
const root = () => path.join(dir, 'docker', 'registry', 'v2')
const put = (file: string, data: string | Buffer) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data) }
const parts = (digest: string) => digest.split(':') as [string, string]
/** A blob as the registry keeps it: its digest */
function blob(data: string | Buffer): string {
  const hex = crypto.createHash('sha256').update(data).digest('hex')
  put(path.join(root(), 'blobs', 'sha256', hex.slice(0, 2), hex, 'data'), data)
  return `sha256:${hex}`
}
const link = (repo: string, digest: string) => put(path.join(root(), 'repositories', repo, '_layers', ...parts(digest), 'link'), digest)
const layer = (repo: string, size: number) => { const d = blob(crypto.randomBytes(size)); link(repo, d); return d }
const revision = (repo: string, digest: string) => path.join(root(), 'repositories', repo, '_manifests', 'revisions', ...parts(digest), 'link')
const tagLink = (repo: string, tag: string) => path.join(root(), 'repositories', repo, '_manifests', 'tags', tag, 'current', 'link')
/** A version of the image: its digest and how large its manifest is */
function version(repo: string, manifest: unknown, tag?: string): { digest: string; size: number } {
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest), digest = blob(text)
  put(revision(repo, digest), digest)
  if (tag) put(tagLink(repo, tag), digest)
  return { digest, size: text.length }
}
const image = (config: string, ...layers: string[]) => ({ schemaVersion: 2, config: { digest: config }, layers: layers.map(digest => ({ digest })) })
/** As the registry deletes a version: the files go, their folders stay */
const remove = (repo: string, digest: string, tag?: string) => { fs.rmSync(revision(repo, digest)); if (tag) fs.rmSync(path.join(tagLink(repo, tag), '..', '..'), { recursive: true }) }

/** Counted now, whatever was asked before */
let clock = 0
const use = (raw: string, most?: { links?: number; folders?: number; manifests?: number }) => registryUse(raw, () => clock += 1e9, most)

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-registry-'))
  fs.mkdirSync(path.join(root(), 'repositories'), { recursive: true })
  vi.stubEnv('REGISTRY_DATA_DIR', dir)
})
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }) })

describe('what a sandbox has in the registry', () => {
  it('a layer that several of its images have counts once, one that another sandbox has too for each', async () => {
    const base = layer('shop/web', 5000), a = layer('shop/web', 300), c1 = layer('shop/web', 40)
    link('shop/team/api', base)
    const b = layer('shop/team/api', 700), c2 = layer('shop/team/api', 50)
    const v1 = version('shop/web', image(c1, base, a), '1'), v2 = version('shop/team/api', image(c2, base, b), '1')
    link('shopping/web', base)
    const c3 = layer('shopping/web', 60), v3 = version('shopping/web', image(c3, base), '1')
    expect(await use('shop')).toEqual({ used: 5000 + 300 + 40 + 700 + 50 + v1.size + v2.size, loose: 0, tooMany: false })
    expect(await use('shopping')).toMatchObject({ used: 5000 + 60 + v3.size, loose: 0 })
  })
  it('a deleted version makes room at once, but for what other versions have; it is loose until the garbage collection', async () => {
    const base = layer('shop/web', 5000), big = layer('shop/web', 9000), c1 = layer('shop/web', 40), c2 = layer('shop/web', 41)
    const v1 = version('shop/web', image(c1, base), '1'), v2 = version('shop/web', image(c2, base, big), '2')
    expect(await use('shop')).toMatchObject({ used: 5000 + 40 + v1.size + 9000 + 41 + v2.size, loose: 0 })
    remove('shop/web', v2.digest, '2')
    expect(await use('shop')).toMatchObject({ used: 5000 + 40 + v1.size, loose: 9000 + 41 })
  })
  it('so does one whose tag went to a newer push: the garbage collection takes it too', async () => {
    const old = layer('shop/web', 4000), next = layer('shop/web', 3000), c = layer('shop/web', 40)
    const v1 = version('shop/web', image(c, old), 'latest'), v2 = version('shop/web', image(c, next), 'latest')
    expect(await use('shop')).toMatchObject({ used: 3000 + 40 + v2.size, loose: 4000 + v1.size })
  })
  it('an image for several platforms: all of them, through its index', async () => {
    const amd = layer('shop/web', 1000), arm = layer('shop/web', 2000), c = layer('shop/web', 40)
    const vs = [version('shop/web', image(c, amd)), version('shop/web', image(c, arm))]
    const index = version('shop/web', { schemaVersion: 2, manifests: vs.map(v => ({ digest: v.digest })) }, '1')
    expect(await use('shop')).toMatchObject({ used: 3040 + vs[0].size + vs[1].size + index.size, loose: 0 })
  })
  it('what is being uploaded is loose: whole layers without an image yet, and parts of one', async () => {
    layer('shop/web', 1234)
    put(path.join(root(), 'repositories', 'shop', 'web', '_uploads', 'a-uuid', 'data'), Buffer.alloc(500))
    expect(await use('shop')).toEqual({ used: 0, loose: 1734, tooMany: false })
  })
  it('nothing pushed: nothing', async () => expect(await use('shop')).toEqual({ used: 0, loose: 0, tooMany: false }))
  it('a manifest that is no JSON, or names what it has no link to, a path or itself: only what is there counts', async () => {
    const mine = layer('shop/web', 100), theirs = blob(Buffer.alloc(9999))
    const odd = version('shop/web', '{not json', 'a')
    const v = version('shop/web', { layers: [{ digest: theirs }, { digest: '../../../etc/passwd' }, { digest: 'sha256:../../x' }, null, 7, { digest: 5 }, { digest: mine }], config: 'x', manifests: {} }, 'b')
    put(tagLink('shop/web', 'c'), 'sha256:../../../x')
    put(tagLink('shop/web', 'd'), theirs)
    expect(await use('shop')).toEqual({ used: 100 + odd.size + v.size, loose: 0, tooMany: false })
  })
  it('a registry that is not mounted is an error, not an empty one', async () => {
    vi.stubEnv('REGISTRY_DATA_DIR', path.join(dir, 'nowhere'))
    await expect(use('shop')).rejects.toThrow()
  })
  it('more links than are counted: too many; the folder that a deleted one leaves is none', async () => {
    const ls = [1, 2, 3, 4].map(n => layer('shop/web', n))
    expect(await use('shop', { links: 4 })).toEqual({ used: 0, loose: 0, tooMany: true })
    for (const d of ls.slice(1)) fs.rmSync(path.join(root(), 'repositories', 'shop', 'web', '_layers', ...parts(d), 'link'))
    expect(await use('shop', { links: 4 })).toEqual({ used: 0, loose: 1, tooMany: false })
    expect(await use('shop', { folders: 4 })).toMatchObject({ tooMany: true })
  })
  it('uploads that were begun are counted no further than that either', async () => {
    for (let i = 0; i < 5; i++) put(path.join(root(), 'repositories', 'shop', 'web', '_uploads', `u${i}`, 'data'), 'x')
    expect(await use('shop', { links: 3 })).toMatchObject({ tooMany: true })
  })
  it('more in manifests than is read: what the rest name is loose', async () => {
    const a = layer('shop/web', 1000), b = layer('shop/web', 1000)
    const v1 = version('shop/web', image(a), '1'), v2 = version('shop/web', image(b), '2')
    expect(await use('shop', { manifests: v1.size + v2.size - 1 })).toEqual({ used: 1000 + v1.size + v2.size, loose: 1000, tooMany: false })
  })
  it('asked again while it is counted, and for as long as that took: one count', async () => {
    let at = 0
    const a = registryUse('once', () => at)
    at = 100
    expect(registryUse('once', () => at)).toBe(a)
    await a
    at = 199
    expect(registryUse('once', () => at)).toBe(a)
    at = 201
    expect(registryUse('once', () => at)).not.toBe(a)
  })
})

describe('while it is counted', () => {
  const NONE = { used: 5, loose: 0, tooMany: false }
  const never = () => new Promise<typeof NONE>(() => {})
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  it('a call waits a second, then gets the last count, or none when there was none yet', async () => {
    const first = registryUsage('slow', never)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await first).toBeNull()
    vi.useRealTimers()
    layer('slow/web', 70)
    await registryUse('slow')
    vi.useFakeTimers()
    const next = registryUsage('slow', never)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await next).toMatchObject({ loose: 70, full: null })
  })
  it('only a few calls wait at once: the others are answered at once, and none that waits holds a place for good', async () => {
    const waiting = Array.from({ length: 16 }, () => registryUsage('slow2', never))
    expect(await registryUsage('slow2', never)).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all(waiting)
    expect(await registryUsage('slow2', async () => NONE)).toMatchObject({ used: 5 })
  })
  it('one that fails: the call fails', async () => {
    await expect(registryUsage('slow3', async () => { throw new Error('no disk') })).rejects.toThrow('no disk')
  })
})

describe('its limit', () => {
  it.each([[undefined, 10 * 1024 ** 3], ['', 10 * 1024 ** 3], ['500m', 500 * 1024 ** 2], ['0', null]])('SANDBOX_REGISTRY=%s', (v, bytes) => {
    expect(registryLimit({ SANDBOX_REGISTRY: v })).toEqual({ bytes, warnings: [] })
  })
  it.each(['10', '-1g', 'off', '10gb'])('%s is no size: the default, and a warning', v => {
    expect(registryLimit({ SANDBOX_REGISTRY: v })).toEqual({ bytes: 10 * 1024 ** 3, warnings: [expect.stringContaining(`SANDBOX_REGISTRY=${v} is not a size`)] })
  })
  it('its images stop a push at the limit; with what is loose, at twice the limit', () => {
    const full = (used: number, loose = 0, limit: number | null = 100, tooMany = false) => fullBy({ used, loose, tooMany }, limit)
    expect([full(99), full(100), full(300)]).toEqual([null, 'images', 'images'])
    expect([full(99, 100), full(99, 101), full(0, 200)]).toEqual([null, 'loose', 'loose'])
    expect([full(0, 0, 100, true), full(1e15, 1e15, null, true)]).toEqual(['loose', null])
  })
  it('both together', async () => {
    vi.stubEnv('SANDBOX_REGISTRY', '1k')
    version('full/web', image(layer('full/web', 1), layer('full/web', 2000)), '1')
    expect(await registryUsage('full')).toMatchObject({ limit: 1024, loose: 0, full: 'images' })
  })
})
