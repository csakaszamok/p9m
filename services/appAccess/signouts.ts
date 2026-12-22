import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWrite'
import { SESSION_MAX_AGE } from '../cookies'

/**
 * When each user last signed out of Purgatorium (ms): an app cookie or ticket issued before that is refused, so
 * signing out ends that person's app cookies on every app and device. In memory, kept in data/app-signouts.json
 * (forwardAuth and /logout run in the same process). An unreadable file counts as none: nobody is locked out.
 * The login service keeps its own dates, which end sessions and Hub cookies; this one ends the apps'.
 */
const file = () => process.env.APP_SIGNOUTS_FILE ?? '/app/data/app-signouts.json'
let map: Map<string, number> | null = null
/** "Sign everyone out" is kept under this: no user's name (an e-mail address, or admin) */
const EVERYONE = '*'

function load(): Map<string, number> {
  if (map) return map
  map = new Map()
  let text: string
  try { text = fs.readFileSync(file(), 'utf8') } catch { return map /* none yet */ }
  try {
    const data: unknown = JSON.parse(text)
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [sub, at] of Object.entries(data)) if (typeof at === 'number' && Number.isFinite(at)) map.set(sub.toLowerCase(), at)
    }
  } catch {
    // Not overwritten by the next sign-out: kept aside, for the admin to look at
    try { fs.renameSync(file(), `${file()}.corrupt`) } catch { /* left as it is */ }
    console.warn(`[app-access] ${file()} is not readable JSON: kept as ${file()}.corrupt, starting empty`)
  }
  return map
}

/**
 * A cookie or ticket never outlives the Purgatorium sign-in it came from (SESSION_MAX_AGE from its issue), so a
 * sign-out older than that ends nothing still valid: dropped when the next one is recorded.
 */
export function recordSignOut(sub: string, now = Date.now()): void {
  const m = load()
  for (const [s, at] of m) if (at < now - SESSION_MAX_AGE * 1000) m.delete(s)
  m.set(sub.toLowerCase(), now)
  save(m)
}

/** Everyone was signed out at this time (ms). It never goes back: a clock set back brings no cookie back. False: it counts now, but could not be kept for the next start */
export function recordSignOutAll(at: number): boolean {
  const m = load()
  m.set(EVERYONE, Math.max(at, m.get(EVERYONE) ?? 0))
  return save(m)
}

function save(m: Map<string, number>): boolean {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    writeFileAtomic(file(), JSON.stringify(Object.fromEntries(m)))
    return true
  } catch (e) {
    console.warn(`[app-access] could not keep a sign-out in ${file()}: ${(e as Error).message}`)
    return false
  }
}

/** When this user last signed out, or was signed out with everyone: the later one */
export function signedOutAt(sub: string): number | null {
  const m = load()
  const at = Math.max(m.get(sub.toLowerCase()) ?? -Infinity, m.get(EVERYONE) ?? -Infinity)
  return at === -Infinity ? null : at
}

export function _resetSignOuts(): void { map = null }
