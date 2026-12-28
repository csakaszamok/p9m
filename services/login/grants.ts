import crypto from 'node:crypto'
import type { GrantFor } from './ops'

/**
 * What a user agreed to and a program without a sign-in collects later (a project link, the device sign-in): a code that
 * works once. In memory only: after a restart they agree again.
 */
export const GRANT_TTL_MS = 15 * 60_000
/** Most at once, so that nobody can fill the memory */
export const GRANT_MAX = 10_000
/** Most of one owner, so that nobody uses up the others'; and as many again that their tokens left, which use up none of what they agree to themselves */
export const GRANT_MAX_PER_OWNER = 100

/** admin: an admin agreed to it (whoever its owner is). tokenId: the token that left it, not a person */
export interface Grant { owner: string; admin: boolean; tokenId?: string; for: GrantFor }

// Kept by its hash: a lookup's time says nothing of a code, and the memory holds none that works
const keyOf = (code: string) => crypto.createHash('sha256').update(code).digest('hex')

export function createGrants(now: () => number = Date.now, ttl = GRANT_TTL_MS) {
  const live = new Map<string, { grant: Grant; made: number }>()
  // Also one from the future: the clock was set back, and would give it more than its time
  const over = (made: number) => now() < made || now() >= made + ttl
  return {
    /** A new code; null when there are too many */
    make(g: Grant): string | null {
      let mine = 0
      for (const [k, v] of live) {
        if (over(v.made)) live.delete(k)
        else if (v.grant.owner === g.owner && (v.grant.tokenId === undefined) === (g.tokenId === undefined)) mine++
      }
      if (live.size >= GRANT_MAX || mine >= GRANT_MAX_PER_OWNER) return null
      const code = crypto.randomBytes(32).toString('base64url')
      live.set(keyOf(code), { grant: { owner: g.owner, admin: g.admin, ...(g.tokenId !== undefined ? { tokenId: g.tokenId } : {}), for: g.for }, made: now() })
      return code
    },
    /** What the code stands for, and it still works after */
    look(code: string): Grant | null {
      const g = live.get(keyOf(code))
      return g && !over(g.made) ? g.grant : null
    },
    /** What the code stands for, once: gone before anything is done with it, so a second use finds nothing */
    take(code: string): Grant | null {
      const key = keyOf(code)
      const g = live.get(key)
      live.delete(key)
      return g && !over(g.made) ? g.grant : null
    },
    /** Whether any still works */
    some(): boolean { return [...live.values()].some(v => !over(v.made)) },
    /** A sandbox that is deleted: a new one of the same name is not the one that was agreed to */
    forget(sandbox: string): void { for (const [k, v] of live) if (v.grant.for.kind === 'sandbox' && v.grant.for.sandbox === sandbox) live.delete(k) },
    clear(): void { live.clear() },
  }
}
