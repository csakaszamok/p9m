import fs from 'fs'
import { imagesKeepMs, imagesKeepWarnings } from '../archiveKeep'
import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import { backupConfig } from '../backup/config'
import { keptSandboxes } from '../backup/state'
import { rawNameOf, sandboxName } from '../naming'
import { sandboxesDir } from '../sandboxPaths'
import { keepClock, WEEK } from './keepClock'
import { clearName, removedNames } from './nameOwners'
import type { RemovedName } from './types'

/**
 * The images of removed sandboxes go from the registry by themselves, REGISTRY_KEEP_DELETED after the removal. No new
 * sandbox gets the name; a restore of the sandbox's own backup may, under its old name: so the images stay as long as
 * its backups do. The name stays its owner's (nameOwners.ts).
 */

/** After it is set or changed nothing goes for as long as it says, a week at the least */
const clock = keepClock('images-keep.json', () => imagesKeepMs(), keep => Math.max(WEEK, keep))

/**
 * Raw name → when its backups' time is over; null: not known. That is so while backups are off: they are in their storage
 * all the same, and can be restored once backups are on again. Throws when the list of them cannot be read
 */
function withBackups(): Map<string, number | null> {
  const keep = backupConfig()?.keepDeletedMs, out = new Map<string, number | null>()
  for (const d of keptSandboxes()) {
    const raw = rawNameOf(d.name), until = keep === undefined ? NaN : Date.parse(d.deletedAt) + keep
    if (raw) out.set(raw, isNaN(until) || out.get(raw) === null ? null : Math.max(out.get(raw) ?? 0, until))
  }
  return out
}

/** When the images of a sandbox removed at that time go; null: not by themselves, or that cannot be told */
export function imagesGo(now = Date.now()): (raw: string, removedAt: string | undefined) => string | null {
  const goes = clock.deletedOn(now)
  let backups = new Map<string, number | null>()
  try { if (goes) backups = withBackups() } catch (err) {
    console.error('[registry] when the images of removed sandboxes go cannot be told:', err instanceof Error ? err.message : err)
    return () => null
  }
  return (raw, removedAt) => {
    const kept = backups.get(raw)
    return goes && removedAt && kept !== null ? new Date(Math.max(goes(removedAt), kept ?? 0)).toISOString() : null
  }
}

/** For the admin's list, with the day the images go */
export function removedWithDates(): RemovedName[] {
  const goes = imagesGo()
  return removedNames().map(n => {
    const at = n.images ? goes(n.name, n.removed_at) : null
    return at ? { ...n, images_until: at } : n
  })
}

/** Those that could not go at an earlier look: said once */
const said = new Set<string>()

/**
 * One look. Only what was a sandbox's by the list of names goes: a repository that an admin pushed under another name
 * stays. What cannot go now is tried at the next look.
 */
export async function deleteOldImages(now = Date.now()): Promise<void> {
  const goes = clock.deletedOn(now)
  clock.look(now)
  if (!goes) return
  // Not to be read, it would look as if no sandbox were there, or no backup: throws, and nothing goes
  fs.readdirSync(sandboxesDir())
  const backups = withBackups()
  for (const { name: raw, owner, removed_at, images } of removedNames()) {
    if (!images || !removed_at || backups.has(raw) || !(goes(removed_at) <= now)) continue
    let outcome: 'ok' | 'failed' = 'ok'
    try {
      await clearName(raw)
      said.delete(raw)
      console.log(`[registry] the images of ${raw}, removed on ${removed_at.slice(0, 10)}, are deleted: older than REGISTRY_KEEP_DELETED`)
    } catch (err) {
      if (said.has(raw)) continue
      said.add(raw)
      outcome = 'failed'
      console.error(`[registry] the images of the removed ${raw} could not be deleted, tried again every hour:`, err instanceof Error ? err.message : err)
    }
    void recordEvent({ action: 'registry.expired', outcome, channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name: sandboxName(raw), ...(owner ? { owner } : {}) }, detail: { removed_at } })
  }
}

/** Once an hour, the first time an hour after the start */
export function startImagesKeep(): void {
  let busy = false
  setInterval(() => {
    if (busy) return
    busy = true
    void deleteOldImages().catch(err => console.error('[registry] old images of removed sandboxes were not looked for:', err instanceof Error ? err.message : err)).finally(() => { busy = false })
  }, 3600_000).unref()
  for (const w of imagesKeepWarnings()) console.warn(w)
  // From now on, so that the dates in the console hold
  try { clock.look() } catch (err) { console.error('[registry] data/executor/images-keep.json could not be written:', err instanceof Error ? err.message : err) }
}
