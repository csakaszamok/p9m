// A limit on events whose caller was not authenticated (a refused request, a refused registry login, a terminal refused,
// a refused sign-in, a device code asked for): anyone on the internet can cause them, and each would stay in the file.
// Per address and action 30 are written in 10 minutes, and 600 from all addresses together; the rest are counted, and
// an audit.limited event says how many, when the window ends. Successful sign-ins and authenticated callers are never
// limited (they do not come here).
import { SYSTEM } from './event'
import type { EventInput } from './event'

export const LIMIT_WINDOW_MS = 10 * 60_000
/** Events written per address and action in a window */
export const PER_ADDRESS = 30
/** Events written from all addresses together in a window */
export const ALL_ADDRESSES = 600
/** Addresses remembered at most; what comes from others is counted with all addresses */
export const MAX_ADDRESSES = 2000
const FLUSH_EVERY_MS = 60_000

// start: on the clock that never steps back (windows); since: the wall time it started (the event says it)
interface Count { action: string; ip?: string; start: number; since: number; n: number; left: number }

export class AuditLimiter {
  private byKey = new Map<string, Count>()
  private all = { start: -Infinity, since: 0, n: 0, left: new Map<string, number>() }
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private write: (e: EventInput) => void, private now: () => number = () => performance.now(), private wall: () => number = Date.now) {}

  /**
   * Writes the event, or counts it when its address and action, or all addresses, are over their limit. `more`: what
   * costs something to find out, asked only for an event that is written.
   */
  record(e: EventInput, more?: () => Partial<EventInput>): void {
    const t = this.now()
    this.rollAll(t)
    const key = `${e.ip ?? ''} ${e.action}`
    let c = this.byKey.get(key)
    if (c && t - c.start >= LIMIT_WINDOW_MS) { this.close(c); this.byKey.delete(key); c = undefined }
    if (c && c.n >= PER_ADDRESS) { c.left++; this.arm(); return }
    // The first refused sign-in of an address is written at once, whatever the others do
    const firstSignIn = !c && e.action.startsWith('login.')
    if (this.all.n >= ALL_ADDRESSES && !firstSignIn) { this.countAll(e.action); return }
    if (!c) {
      if (this.byKey.size >= MAX_ADDRESSES) { this.countAll(e.action); return }
      c = { action: e.action, ...(e.ip ? { ip: e.ip } : {}), start: t, since: this.wall(), n: 0, left: 0 }
      this.byKey.set(key, c)
      this.arm()
    }
    c.n++
    this.all.n++
    this.write(more ? { ...e, ...more() } : e)
  }

  /** Writes what the windows that ended left out, and forgets them (the timer's work; tests call it). */
  flush(t: number = this.now()): void {
    for (const [key, c] of this.byKey) if (t - c.start >= LIMIT_WINDOW_MS) { this.close(c); this.byKey.delete(key) }
    this.rollAll(t)
    if (!this.byKey.size && !this.all.left.size && this.timer) { clearInterval(this.timer); this.timer = null }
  }

  /** Forgets every count, writing nothing (tests). */
  reset(): void {
    this.byKey.clear()
    this.all = { start: -Infinity, since: 0, n: 0, left: new Map() }
    if (this.timer) { clearInterval(this.timer); this.timer = null }
  }

  /** Addresses remembered (tests). */
  size(): number { return this.byKey.size }
  /** Whether the timer is there and keeps no process alive; null without one (tests). */
  timerUnref(): boolean | null { return this.timer ? !this.timer.hasRef() : null }

  private countAll(action: string): void {
    this.all.left.set(action, (this.all.left.get(action) ?? 0) + 1)
    this.arm()
  }

  private rollAll(t: number): void {
    if (t - this.all.start < LIMIT_WINDOW_MS) return
    for (const [action, count] of this.all.left) this.limited(action, count, this.all.since)
    this.all = { start: t, since: this.wall(), n: 0, left: new Map() }
  }

  private close(c: Count): void {
    if (c.left) this.limited(c.action, c.left, c.since, c.ip)
  }

  private limited(action: string, count: number, since: number, ip?: string): void {
    try {
      this.write({
        action: 'audit.limited', outcome: 'ok', channel: 'system', actor: SYSTEM,
        ...(ip ? { ip } : {}),
        detail: { action, count, since: new Date(since).toISOString() },
      })
    } catch { /* never mind */ }
  }

  private arm(): void {
    if (!this.timer) this.timer = setInterval(() => { try { this.flush() } catch { /* never mind */ } }, FLUSH_EVERY_MS).unref()
  }
}
