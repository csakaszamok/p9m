// Claude desktop session requests: the menu item's creator token asks for one (with the item's SSH key), the browser
// chooser lets the token's owner pick a sandbox (or a new one), and the item's script polls until the sandbox's
// claude-code container is up. Like the device flow, in memory: a restart just means opening the item again.
import crypto from 'node:crypto'

/** How long a request works, from when it was made */
export const SESSION_TTL_MS = 10 * 60_000
/** Most unexpired requests at once, so nobody can fill the memory */
export const SESSION_MAX_PENDING = 10_000
/** Most pending requests of one token: a new one beyond it pushes out that token's oldest pending one */
export const SESSION_MAX_PER_TOKEN = 20

export type SessionStatus = 'pending' | 'preparing' | 'ready' | 'failed' | 'expired'
export interface SessionRequest { tokenId: string; owner: string; key: string }
export interface SessionView extends SessionRequest { status: SessionStatus; sandbox?: string; error?: string }

interface Entry extends SessionRequest { status: Exclude<SessionStatus, 'expired'>; expires: number; claimed: boolean; sandbox?: string; error?: string }

/** The unexpired requests (until purged), oldest first: each one expires a fixed time after it was made */
const sessions = new Map<string, Entry>()
/** Expired requests, kept one more TTL so the poll can say so (they count for no cap), oldest first */
const expired = new Map<string, Entry>()
/** The unexpired request ids of each token, oldest first */
const byToken = new Map<string, Set<string>>()

function drop(id: string, e: Entry) {
  sessions.delete(id)
  const mine = byToken.get(e.tokenId)
  mine?.delete(id)
  if (mine && !mine.size) byToken.delete(e.tokenId)
}

/**
 * Moves the expired ones aside and forgets those expired a TTL ago. Both maps are in the order of expiry (insertion
 * order, a fixed TTL), so each walk stops at the first one still to keep: a start costs nothing at the cap.
 */
function purge(now: number) {
  for (const [id, e] of sessions) {
    if (e.expires > now) break
    drop(id, e)
    expired.set(id, e)
  }
  for (const [id, e] of expired) {
    if (e.expires + SESSION_TTL_MS > now) break
    expired.delete(id)
  }
}

/** The live (unexpired) entry; null when unknown or expired */
function live(id: string, now: number): Entry | null {
  const e = sessions.get(id)
  return e && e.expires > now ? e : null
}

/** A new request; throws at the cap */
export function startSession(req: SessionRequest, now = Date.now()): { id: string } {
  purge(now)
  const mine = byToken.get(req.tokenId)
  if (mine && mine.size >= SESSION_MAX_PER_TOKEN) {
    // Oldest first (a Set keeps insertion order): one nobody has picked for yet; one being chosen, prepared or
    // answered is a session under way
    for (const id of mine) {
      const e = sessions.get(id)
      if (e && e.status === 'pending' && !e.claimed) { drop(id, e); break }
    }
  }
  if (sessions.size >= SESSION_MAX_PENDING) throw new Error('too many pending')
  // 24 random bytes: 32 url-safe characters
  let id = crypto.randomBytes(24).toString('base64url')
  while (sessions.has(id) || expired.has(id)) id = crypto.randomBytes(24).toString('base64url')
  sessions.set(id, { tokenId: req.tokenId, owner: req.owner, key: req.key, status: 'pending', expires: now + SESSION_TTL_MS, claimed: false })
  byToken.set(req.tokenId, (byToken.get(req.tokenId) ?? new Set()).add(id))
  return { id }
}

/** The request as it stands; null when unknown (or long gone) */
export function sessionById(id: string, now = Date.now()): SessionView | null {
  const e = sessions.get(id) ?? expired.get(id)
  if (!e) return null
  const view: SessionView = { tokenId: e.tokenId, owner: e.owner, key: e.key, status: e.expires > now ? e.status : 'expired' }
  if (e.sandbox !== undefined) view.sandbox = e.sandbox
  if (e.error !== undefined) view.error = e.error
  return view
}

/** Takes a pending request for the chooser's work (a create takes a while): a second click finds it busy */
export function claimSession(id: string, now = Date.now()): boolean {
  const e = live(id, now)
  if (!e || e.status !== 'pending' || e.claimed) return false
  e.claimed = true
  return true
}

/** The choice was refused (not the user's sandbox): pending and free again, to pick another */
export function releaseSession(id: string, now = Date.now()): void {
  const e = live(id, now)
  if (e && e.status === 'pending') e.claimed = false
}

/** pending -> preparing, for this sandbox; false when unknown, expired or no longer pending */
export function approveSession(id: string, sandbox: string, now = Date.now()): boolean {
  const e = live(id, now)
  if (!e || e.status !== 'pending') return false
  e.status = 'preparing'
  e.sandbox = sandbox
  return true
}

/** preparing -> ready */
export function markReady(id: string, now = Date.now()): boolean {
  const e = live(id, now)
  if (!e || e.status !== 'preparing') return false
  e.status = 'ready'
  return true
}

/** pending or preparing -> failed, with what the script shows */
export function markFailed(id: string, message: string, now = Date.now()): boolean {
  const e = live(id, now)
  if (!e || (e.status !== 'pending' && e.status !== 'preparing')) return false
  e.status = 'failed'
  e.error = message
  return true
}

/** For tests */
export function _resetSessions(): void {
  sessions.clear()
  expired.clear()
  byToken.clear()
}
