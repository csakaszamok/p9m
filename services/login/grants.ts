import crypto from 'node:crypto'
import type { GrantFor } from './ops'

/**
 * What a user agreed to and a program without a sign-in collects later (a project link, the device sign-in): a code that
 * works once. In memory only: after a restart they agree again.
 */
export const GRANT_TTL_MS = 15 * 60_000
/** Most at once, so that nobody can fill the memory */
export const GRANT_MAX = 10_000

export interface Grant { owner: string; for: GrantFor }

// Kept by its hash: a lookup's time says nothing of a code, and the memory holds none that works
const keyOf = (code: string) => crypto.createHash('sha256').update(code).digest('hex')

export function createGrants(now: () => number = Date.now) {
  const live = new Map<string, Grant & { expires: number }>()
  return {
    /** A new code; null when there are too many */
    make(g: Grant): string | null {
      for (const [k, v] of live) if (v.expires <= now()) live.delete(k)
      if (live.size >= GRANT_MAX) return null
      const code = crypto.randomBytes(32).toString('base64url')
      live.set(keyOf(code), { owner: g.owner, for: g.for, expires: now() + GRANT_TTL_MS })
      return code
    },
    /** What the code stands for, once: gone before anything is done with it, so a second use finds nothing */
    take(code: string): Grant | null {
      const key = keyOf(code)
      const g = live.get(key)
      live.delete(key)
      return g && g.expires > now() ? { owner: g.owner, for: g.for } : null
    },
    clear(): void { live.clear() },
  }
}
