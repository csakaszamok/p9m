import fs from 'fs'
import { archiveKeepMs } from '../archiveKeep'
import { writeFileAtomic } from '../atomicWrite'
import { executorFile } from '../dataPaths'

/**
 * Since when ARCHIVE_KEEP is as it is now, in data/executor/archive-keep.json. Turned on or changed, it deletes nothing
 * for a week: whoever set it by mistake, or did not know of an old archive, sees the dates on the Archived page first.
 * The same after a week without a look: the server was off for long, or its clock is wrong.
 */
const WEEK = 7 * 86_400_000
interface State { keep: number; since: number; looked: number }
const file = () => executorFile('archive-keep.json')

function read(): State | null {
  try {
    const s = JSON.parse(fs.readFileSync(file(), 'utf8')) as State
    return [s.keep, s.since, s.looked].every(n => Number.isFinite(n)) ? s : null
  } catch { return null }
}

/** As it counts now: from now on anew where what was written down does not hold any more */
function current(keep: number, now: number): State {
  const s = read()
  const holds = s && s.keep === keep && s.since <= now && s.looked <= now && now - s.looked < WEEK
  return { keep, since: holds ? s.since : now, looked: now }
}

/** When an archive of this time is deleted by itself; null: never */
export function deletedOn(now = Date.now()): ((archivedAt: string) => number) | null {
  const keep = archiveKeepMs()
  if (keep === null) return null
  const { since } = current(keep, now)
  return at => Math.max(Date.parse(at) + keep, since + WEEK)
}

/** One look, written down. Throws when it cannot be: the week would begin again at each start, so nothing is deleted. */
export function look(now = Date.now()): void {
  const keep = archiveKeepMs()
  if (keep === null) fs.rmSync(file(), { force: true })
  else writeFileAtomic(file(), JSON.stringify(current(keep, now)))
}
