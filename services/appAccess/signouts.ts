import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWrite'

/**
 * When each user last signed out of Purgatorium (ms): an app cookie or ticket issued before that is refused, so
 * signing out ends that person's app cookies on every app and device. In memory, kept in data/app-signouts.json
 * (forwardAuth and /logout run in the same process). An unreadable file counts as none: nobody is locked out.
 */
const file = () => process.env.APP_SIGNOUTS_FILE ?? '/app/data/app-signouts.json'
let map: Map<string, number> | null = null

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

export function recordSignOut(sub: string, now = Date.now()): void {
  const m = load()
  m.set(sub.toLowerCase(), now)
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    writeFileAtomic(file(), JSON.stringify(Object.fromEntries(m)))
  } catch (e) { console.warn(`[app-access] could not keep a sign-out in ${file()}: ${(e as Error).message}`) }
}

export function signedOutAt(sub: string): number | null {
  return load().get(sub.toLowerCase()) ?? null
}

export function _resetSignOuts(): void { map = null }
