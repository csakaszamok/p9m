import fs from 'fs'
import path from 'path'
import { concurrency, within } from '../concurrency'
import { parseMemory } from '../memorySize'
import type { RegistryUsage } from './ops'
import { openStorage } from './registryStorage'

/**
 * How much a sandbox has in the registry, counted from the registry's own files, and whether it may push more
 * (SANDBOX_REGISTRY). Everything counts once, however many of its images have it; what other sandboxes have as well
 * counts for each of them. The registry cannot be told a limit, so it is the token for a push that is refused
 * (registryToken.ts): an upload under way is not broken off.
 */

const FALLBACK = '10g'
/** SANDBOX_REGISTRY: what one sandbox's images may take, 10 GB by default; 0: no limit (bytes null) */
export function registryLimit(env: NodeJS.ProcessEnv = process.env): { bytes: number | null; warnings: string[] } {
  const raw = (env.SANDBOX_REGISTRY ?? '').trim()
  if (raw === '0') return { bytes: null, warnings: [] }
  const v = raw === '' ? parseMemory(FALLBACK) : parseMemory(raw)
  return v === null ? { bytes: parseMemory(FALLBACK), warnings: [`SANDBOX_REGISTRY=${raw} is not a size like 10g: using ${FALLBACK}`] } : { bytes: v, warnings: [] }
}

/**
 * bytes. used: in its images, those that have a tag. loose: in none of them (any more): what is being uploaded, and what
 * was deleted or lost its tag to a newer push, which the weekly garbage collection takes. tooMany: more files than are
 * counted
 */
export interface RegistryUse { used: number; loose: number; tooMany: boolean }

/**
 * What stops a push. Deleting makes room at once, so that nobody waits a week for it; and so that pushing and deleting
 * by turns does not fill the disk meanwhile, there is an end for both together: twice the limit
 */
export function fullBy(u: RegistryUse, limit: number | null): 'images' | 'loose' | null {
  if (limit === null) return null
  if (u.used >= limit) return 'images'
  return u.tooMany || u.used + u.loose >= 2 * limit ? 'loose' : null
}

/** Links to layers and versions that are counted, in all of a sandbox's repositories: thousands of images have fewer */
const LINKS = 50_000
/** Folders that are looked into for them. The registry leaves the folder of each link it deletes, also at the garbage collection: they only become more */
const FOLDERS = 500_000
/** The registry takes no manifest over 4 MB; and of all of a sandbox's this much is read, where thousands of images have a few MB: what the others name is loose */
const MANIFEST = 4 * 1024 ** 2, MANIFESTS = 100 * 1024 ** 2
/** Parts that one manifest names: an image has at most 127 layers */
const NAMED = 5000
const MOST = { links: LINKS, folders: FOLDERS, manifests: MANIFESTS }
/** Files at once, for all counts: Node has four threads for files, and the executor's other work needs them too */
const io = concurrency(2)

const gone = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')
/** Of something that a delete or the garbage collection may take away meanwhile */
async function ifThere<T>(look: () => Promise<T>, none: T): Promise<T> {
  try { return await io(look) } catch (err) { if (gone(err)) return none; throw err }
}
const foldersIn = (dir: string) => ifThere(async () => (await fs.promises.readdir(dir, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name), [] as string[])
const sizeOf = (file: string) => ifThere(async () => (await fs.promises.stat(file)).size, 0)
const textOf = (file: string) => ifThere(() => fs.promises.readFile(file, 'latin1'), '')

/** `sha256/<hex>`, as the registry's folders have it */
type Digest = string
const HEX = /^[a-f0-9]{32,128}$/, ALGORITHM = /^[a-z0-9]{1,20}$/
function digestOf(link: string): Digest | null {
  const [algorithm, hex, more] = link.split(':')
  return more === undefined && ALGORITHM.test(algorithm) && HEX.test(hex ?? '') ? `${algorithm}/${hex}` : null
}

/**
 * What a manifest names: its config and layers, or the platforms' manifests. Looked for in its text: its owner writes
 * what they like into it, and 4 MB of that take JSON.parse most of a second, in which the executor does nothing else
 */
function namedIn(manifest: string): Set<Digest> {
  const named = new Set<Digest>()
  let n = 0
  for (const m of manifest.matchAll(/"digest"\s*:\s*"([a-z0-9]{1,20}):([a-f0-9]{32,128})"/g)) {
    if (++n > NAMED) break
    named.add(`${m[1]}/${m[2]}`)
  }
  return named
}

async function count(raw: string, most: typeof MOST): Promise<RegistryUse> {
  const { repositories, blobs } = openStorage()
  const blobFile = (d: Digest) => { const [algorithm, hex] = d.split('/'); return path.join(blobs, algorithm, hex.slice(0, 2), hex, 'data') }
  // What it has a link to; and what its tags name
  const layers = new Set<Digest>(), versions = new Set<Digest>(), tagged = new Set<Digest>()
  let links = 0, folders = 0, uploads = 0
  const tooMany = () => links >= most.links || folders >= most.folders

  /** <dir>/<algorithm>/<hex>/link: deleting takes the file and leaves its folder */
  async function linksIn(dir: string, into: Set<Digest>): Promise<void> {
    for (const algorithm of await foldersIn(dir)) for (const hex of await foldersIn(path.join(dir, algorithm))) {
      if (tooMany()) return
      folders++
      if (HEX.test(hex) && await sizeOf(path.join(dir, algorithm, hex, 'link'))) { links++; into.add(`${algorithm}/${hex}`) }
    }
  }
  /** <dir>/<tag>/current/link: the version it names */
  async function tagsIn(dir: string): Promise<void> {
    for (const tag of await foldersIn(dir)) {
      if (tooMany()) return
      links++
      const d = digestOf((await textOf(path.join(dir, tag, 'current', 'link'))).trim())
      if (d) tagged.add(d)
    }
  }
  /** A repository's name may have more parts: folders in folders. The registry's own begin with _ */
  async function repository(dir: string): Promise<void> {
    for (const name of await foldersIn(dir)) {
      if (tooMany()) return
      const at = path.join(dir, name)
      if (name === '_layers') await linksIn(at, layers)
      else if (name === '_manifests') { await linksIn(path.join(at, 'revisions'), versions); await tagsIn(path.join(at, 'tags')) }
      else if (name === '_uploads') for (const id of await foldersIn(at)) {
        if (tooMany()) return
        links++
        uploads += await sizeOf(path.join(at, id, 'data'))
      }
      else if (!name.startsWith('_')) { folders++; await repository(at) }
    }
  }
  await repository(path.join(repositories, raw))
  if (tooMany()) return { used: 0, loose: 0, tooMany: true }

  // From a tag to its version, from an index to its platforms' versions, and to their layers. A set gives what is added
  // to it while it is gone through as well, and each only once
  const inImages = new Set([...tagged].filter(d => versions.has(d)))
  let read = 0
  for (const d of inImages) if (versions.has(d)) {
    const size = await sizeOf(blobFile(d))
    if (size > MANIFEST || (read += size) > most.manifests) continue
    for (const part of namedIn(await textOf(blobFile(d)))) if (layers.has(part) || versions.has(part)) inImages.add(part)
  }
  let used = 0, loose = uploads
  for (const d of new Set([...versions, ...layers])) {
    const size = await sizeOf(blobFile(d))
    if (inImages.has(d)) used += size; else loose += size
  }
  return { used, loose, tooMany: false }
}

const counts = new Map<string, { answer: Promise<RegistryUse>; until: number }>()
/** Each sandbox's last count, for who cannot wait for the next */
const last = new Map<string, RegistryUse>()

/**
 * What a sandbox (its raw name) has there. Whoever asks while it is counted gets the same count; and one that took a
 * while is good for as long as it took, so that asking over and over keeps the disk busy half the time at most.
 */
export function registryUse(raw: string, now: () => number = () => performance.now(), most: Partial<typeof MOST> = {}): Promise<RegistryUse> {
  for (const [r, c] of counts) if (c.until <= now()) counts.delete(r)
  const have = counts.get(raw)
  if (have) return have.answer
  const began = now()
  const entry = { answer: count(raw, { ...MOST, ...most }), until: Infinity }
  counts.set(raw, entry)
  entry.answer.then(u => { entry.until = 2 * now() - began; last.set(raw, u) }, () => { if (counts.get(raw) === entry) counts.delete(raw) })
  return entry.answer
}

/**
 * How long a call waits for a count, and how many calls do at once. A count takes milliseconds, but one of tens of
 * thousands of files on a slow disk many seconds, and each call that waits has one of the places at the executor that
 * all users share (client.ts)
 */
const WAIT_MS = 1000, WAITING = 16
let waiting = 0

/** With its limit, and what of it is full. When counting takes long, what was counted last; null: nothing yet, ask again in a moment */
export async function registryUsage(raw: string, use: (raw: string) => Promise<RegistryUse> = registryUse): Promise<RegistryUsage | null> {
  const { bytes: limit } = registryLimit()
  const counting = use(raw)
  counting.catch(() => {}) // nobody may be waiting for it any more
  let u: RegistryUse | null = null
  if (waiting < WAITING) {
    waiting++
    try { u = await within(WAIT_MS, counting) } finally { waiting-- }
  }
  u ??= last.get(raw) ?? null
  return u && { used: u.used, loose: u.loose, limit, full: fullBy(u, limit) }
}
