/** What the filter's rules share: a refusal, a container's labels, and reading what came as JSON. */

/** A refusal: the rule that said no and the field (or call) it was about. Never holds a value. */
export class Refused extends Error {
  constructor(public readonly rule: string, public readonly field: string) { super(`refused: ${field} (rule: ${rule})`) }
}

export type Labels = Record<string, string>
export const PROJECT = 'com.docker.compose.project'
export const SERVICE = 'com.docker.compose.service'

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
/**
 * Docker reads JSON as Go does: a key in any case is the field, and the last of two wins. Two keys of one object that
 * differ only in that are never Purgatorium's: refused at any depth, whatever each holds.
 */
export function refuseTwins(v: unknown): void {
  if (Array.isArray(v)) { v.forEach(refuseTwins); return }
  if (!isObj(v)) return
  const seen = new Set<string>()
  for (const [key, inner] of Object.entries(v)) {
    // Up and down: Go takes the long s for an s, and the Kelvin sign for a k
    const folded = key.toUpperCase().toLowerCase()
    if (seen.has(folded)) throw new Refused('a key given twice', key.replace(/[^\x21-\x7e]/g, '?').slice(0, 120))
    seen.add(folded)
    refuseTwins(inner)
  }
}
export const isEmpty = (v: unknown): boolean =>
  v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0)
