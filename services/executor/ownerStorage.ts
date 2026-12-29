import { within } from '../concurrency'
import { diskOf } from '../diskUsage'
import { hardDisks } from '../hardDisk'
import { parseMemory } from '../memorySize'
import { rawNameOf } from '../naming'
import { listSandboxDirs } from '../sandboxPaths'
import { archiveSizes } from './archives'
import { removedWithDates } from './imagesKeep'
import { registryUse } from './registryUse'
import type { OwnerStorage, StorageByOwner } from './types'

/**
 * What each owner's sandboxes, images and archives take together, beside what one user may have (USER_DISK). Counted
 * while somebody asks, once a minute at the most. Kept backups do not count, nor what the weekly garbage collection of
 * the registry takes, nor the ready sandboxes, which are nobody's.
 */

const FALLBACK = '100g'
/** USER_DISK: what one user may have in all, 100 GB by default; 0: no limit (bytes null) */
export function userDisk(env: NodeJS.ProcessEnv = process.env): { bytes: number | null; warnings: string[] } {
  const raw = (env.USER_DISK ?? '').trim()
  if (raw === '0') return { bytes: null, warnings: [] }
  const v = parseMemory(raw || FALLBACK)
  return v === null ? { bytes: parseMemory(FALLBACK), warnings: [`USER_DISK=${raw} is not a size like 100g: using ${FALLBACK}`] } : { bytes: v, warnings: [] }
}

/** Where the numbers are from. until: when a removed sandbox's images go; null: not by themselves */
export interface StorageParts {
  /** used: 0 for one never measured */
  sandboxes(): Promise<Array<{ raw: string; owner: string; used: number }>>
  /** What a sandbox's images take, by its raw name */
  images(raw: string): Promise<number>
  /** Those that have images left */
  removed(): Promise<Array<{ raw: string; owner: string; until: string | null }>>
  archives(): Promise<Array<{ owner: string; size: number }>>
}

/** Right after a start: whether the kernel counts the sandboxes is not known. Their number would be 0 for those that it
 * does count, so there is no count at all yet; hardDisk.ts says why */
class NotKnownYet extends Error {}

const PARTS: StorageParts = {
  async sandboxes() {
    const disks = await hardDisks()
    if (!disks) throw new NotKnownYet('what the sandboxes use is not known yet')
    return listSandboxDirs().flatMap(({ name, owner }) => {
      const raw = rawNameOf(name)
      return raw === null ? [] : [{ raw, owner, used: diskOf(name, undefined, disks).used ?? 0 }]
    })
  },
  images: async raw => (await registryUse(raw)).used,
  removed: async () => removedWithDates().flatMap(n => n.images && n.owner !== null ? [{ raw: n.name, owner: n.owner, until: n.images_until ?? null }] : []),
  archives: archiveSizes,
}

/** What could not be read at the last count, by its part: said once */
const failing = new Map<string, string>()
function note(part: string, err: unknown): void {
  if (err === undefined) return void failing.delete(part)
  const why = err instanceof Error ? err.message : String(err)
  if (failing.get(part) === why) return
  failing.set(part, why)
  console.error(`[storage] ${part} cannot be counted, as if they took nothing:`, why)
}

/** Owner → what they have; those who have nothing are left out. What cannot be read counts as nothing, but NotKnownYet
 * ends the count */
export async function countStorage(parts: StorageParts = PARTS): Promise<Record<string, OwnerStorage>> {
  const list = async <T>(part: string, get: () => Promise<T[]>): Promise<T[]> => {
    try { const all = await get(); note(part, undefined); return all } catch (err) {
      if (err instanceof NotKnownYet) throw err
      note(part, err)
      return []
    }
  }
  const owners = new Map<string, OwnerStorage>()
  const add = (owner: string, what: 'sandboxes' | 'images' | 'removed_images' | 'archives', bytes: number): OwnerStorage | undefined => {
    if (!bytes) return owners.get(owner)
    const o = owners.get(owner) ?? { used: 0, sandboxes: 0, images: 0, removed_images: 0, archives: 0 }
    o[what] += bytes
    o.used += bytes
    owners.set(owner, o)
    return o
  }
  // One after another: a count of images has its own number of files at once
  let unread: unknown
  const images = async (raw: string): Promise<number> => {
    try { return await parts.images(raw) } catch (err) { unread ??= err; return 0 }
  }
  for (const s of await list('the sandboxes', parts.sandboxes)) {
    add(s.owner, 'sandboxes', s.used)
    add(s.owner, 'images', await images(s.raw))
  }
  /** Owner → the last day, null once some do not go by themselves */
  const until = new Map<string, string | null>()
  for (const r of await list('the images of removed sandboxes', parts.removed)) {
    const bytes = await images(r.raw)
    if (!bytes) continue
    add(r.owner, 'removed_images', bytes)
    const last = until.get(r.owner)
    until.set(r.owner, last === null || r.until === null ? null : last === undefined || r.until > last ? r.until : last)
  }
  note('some images', unread)
  for (const [owner, day] of until) if (day !== null) owners.get(owner)!.removed_images_until = day
  for (const a of await list('the archives', parts.archives)) add(a.owner, 'archives', a.size)
  return Object.fromEntries(owners)
}

const KEEP_MS = 60_000, WAIT_MS = 1000
let last: { at: number; owners: Record<string, OwnerStorage> } | null = null
let counting: Promise<void> | null = null

/**
 * What was counted last, no older than a minute. When that takes long, whoever started the count waits a second for it
 * and then gets the one before, as the others do at once. null: nothing is counted yet, ask again in a moment
 */
export async function ownersStorage(count: () => Promise<Record<string, OwnerStorage>> = countStorage, now: () => number = Date.now): Promise<StorageByOwner | null> {
  const fresh = last && now() - last.at < KEEP_MS, began = !fresh && !counting
  if (began) {
    counting = count()
      .then(owners => { last = { at: now(), owners } }, err => { if (!(err instanceof NotKnownYet)) console.error('[storage] not counted:', err instanceof Error ? err.message : err) })
      .finally(() => { counting = null })
  }
  if (!fresh && counting && (began || !last)) await within(WAIT_MS, counting)
  return last && { at: new Date(last.at).toISOString(), limit: userDisk().bytes, owners: last.owners }
}

/** For the tests */
export function _resetOwnerStorage(): void { last = null; counting = null; failing.clear() }
