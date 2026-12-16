// sandbox.wake: what woke a sleeping sandbox (a web request, an SSH or TCP connection, the session watch). Recorded
// once per wake that really starts, when the start has ended; wakes other events name (sandbox.start, a terminal, a
// backup's resume) are not recorded again.
import { recordEvent } from './index'
import type { Actor, Channel, Detail, Outcome } from './event'
import { sandboxOwner } from './owner'

export interface WakeCause {
  by: 'web' | 'ssh' | 'tcp' | 'session watch'
  channel: Channel
  actor: Actor
  ip?: string | null
  /** The address asked for (a host, an SNI name) */
  address?: string
  from?: 'asleep' | 'deep_sleep'
  userAgent?: string | null
}

const MAX_ADDRESS = 255
const MAX_USER_AGENT = 200

/** A user agent for the log: control characters removed, at most 200 characters; undefined when nothing is left. */
export function cleanUserAgent(ua: string | null | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const s = (ua ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_USER_AGENT)
  return s || undefined
}

// A start that keeps failing (a page reloading, a client reconnecting) is tried again and again: one failed event per
// sandbox per 10 minutes, whatever path asks; the next one, failed or ok, says how many were left out (attempts). A
// success starts over.
export const FAILED_EVERY_MS = 10 * 60_000
/** Sandboxes remembered at most; the oldest are forgotten first */
export const MAX_FAILING = 1000
type Counted = Map<string, { at: number; left: number }>
const failing: Counted = new Map()
/** Refused because the sandbox is locked: counted apart, so that neither hides the other */
const refused: Counted = new Map()

/** Sandboxes whose failures are being counted (tests). */
export function failingCount(): number { return failing.size }
export function _resetWakeFailures(): void { failing.clear(); refused.clear() }
// Milliseconds that never step back: a wall clock set back must not keep a sandbox's failures unwritten
let clock = (): number => performance.now()
/** Another clock (tests); null: the default. */
export function _setWakeClock(c: (() => number) | null): void { clock = c ?? (() => performance.now()) }

/** Whether this failure (or refusal) is written, and how many were left out before it. */
function failureToWrite(failing: Counted, name: string, now: number): { write: boolean; left: number } {
  const last = failing.get(name)
  if (last && now - last.at < FAILED_EVERY_MS) { last.left++; return { write: false, left: 0 } }
  failing.delete(name)                                           // to the end: the Map's order is the age
  failing.set(name, { at: now, left: 0 })
  while (failing.size > MAX_FAILING) failing.delete(failing.keys().next().value!)
  return { write: true, left: last?.left ?? 0 }
}

/** Writes one sandbox.wake; never throws, never waits. ok: the start succeeded. */
export function recordWake(name: string, ok: boolean, cause: WakeCause): void { record(name, ok ? 'ok' : 'failed', cause) }

/** A sandbox.wake that a lock refused (denied): what keeps trying to wake a locked sandbox. */
export function recordRefusedWake(name: string, cause: WakeCause): void { record(name, 'denied', cause) }

function record(name: string, outcome: Outcome, cause: WakeCause): void {
  try {
    let left = 0
    if (outcome === 'ok') { left = failing.get(name)?.left ?? 0; failing.delete(name) }
    else {
      const f = failureToWrite(outcome === 'denied' ? refused : failing, name, clock())
      if (!f.write) return
      left = f.left
    }
    const owner = sandboxOwner(name)
    const detail: Detail = { by: cause.by }
    if (left) detail.attempts = left
    if (cause.address) detail.address = cause.address.slice(0, MAX_ADDRESS)
    if (cause.from) detail.from = cause.from
    const ua = cleanUserAgent(cause.userAgent)
    if (ua) detail.user_agent = ua
    void recordEvent({
      action: 'sandbox.wake', outcome, channel: cause.channel, actor: cause.actor,
      ...(cause.ip && cause.ip !== 'unknown' ? { ip: cause.ip.slice(0, 100) } : {}),
      target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) },
      detail,
    })
  } catch { /* the audit log never gets in the way of a wake */ }
}

/** A start refused before anything started (the owner's limit, a backup's hold, a lock, a delete): no wake to record. */
export function refusedStart(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'LIMIT' || code === 'HELD' || code === 'LOCKED' || code === 'BAD_SWAP'
}
