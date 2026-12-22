// Sign-in against guessing: failed sign-ins are limited per client address, with a cap on the admin's across all of them.
// Whether the admin's password sign-in is on at all: adminLogin.ts.

/** Failed sign-ins from one address before it has to wait */
export const FREE_FAILURES = 5
/** Failures further apart than this start the count again */
export const FAILURE_WINDOW_MS = 15 * 60_000
/** The first wait; it doubles with each further failure, up to MAX_WAIT_MS */
export const FIRST_WAIT_MS = 60_000
export const MAX_WAIT_MS = 60 * 60_000
/** Failed admin sign-ins from all addresses together in an hour: above it, the admin's sign-in waits for everyone */
export const ADMIN_FAILURES_PER_HOUR = 30
const HOUR = 60 * 60_000

interface Strikes { n: number; last: number; until: number }

export class LoginLimiter {
  private byAddress = new Map<string, Strikes>()
  private adminFailures: number[] = []
  constructor(private now: () => number = Date.now) {}

  /** Milliseconds this address still has to wait (0: it may try). */
  waitFor(address: string): number {
    const s = this.byAddress.get(address)
    return s ? Math.max(0, s.until - this.now()) : 0
  }

  /** Milliseconds until the admin's password sign-in may be tried again by anyone (0: now). */
  adminWait(): number {
    const now = this.now()
    this.adminFailures = this.adminFailures.filter(t => now - t < HOUR)
    return this.adminFailures.length >= ADMIN_FAILURES_PER_HOUR ? this.adminFailures[0] + HOUR - now : 0
  }

  /** A failed sign-in: from the FREE_FAILURES-th on, the address waits 1 min, then 2, 4… up to an hour. */
  failed(address: string, admin = false): void {
    const now = this.now()
    if (admin) this.adminFailures.push(now)
    const s = this.byAddress.get(address)
    const n = s && now - s.last <= Math.max(FAILURE_WINDOW_MS, s.until - s.last) ? s.n + 1 : 1
    const until = n >= FREE_FAILURES ? now + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (n - FREE_FAILURES)) : 0
    this.byAddress.set(address, { n, last: now, until })
    this.prune(now)
  }

  /** A sign-in that worked: the address starts again from nothing. */
  succeeded(address: string): void { this.byAddress.delete(address) }

  // Many addresses (a spread-out attack) must not grow the map without end
  private prune(now: number): void {
    if (this.byAddress.size < 10_000) return
    for (const [a, s] of this.byAddress) if (now - s.last > FAILURE_WINDOW_MS && s.until <= now) this.byAddress.delete(a)
  }
}
