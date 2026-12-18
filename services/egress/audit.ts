import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import { sandboxOwner } from '../audit/owner'
import type { Reason } from './decide'
import type { Target } from './addresses'

/**
 * What a sandbox causes in the audit log, capped per sandbox and day, since a program in it (or its agent's token) can
 * repeat it at will:
 * - egress.blocked: the first refusal of a destination a day, at most 50 a day. Only what was written is remembered.
 * - egress.request: a new request (from inside here, over the API through its route), at most 50 a day.
 * The sandboxes counted are capped too; the oldest is forgotten first.
 */
const PER_DAY = 50
const SANDBOXES = 10_000

interface Day { day: string; written: Set<string>; requests: number }
const days = new Map<string, Day>()

function today(name: string): Day {
  const day = new Date().toISOString().slice(0, 10)
  let d = days.get(name)
  if (!d || d.day !== day) {
    d = { day, written: new Set(), requests: 0 }
    days.delete(name)
    days.set(name, d)
    while (days.size > SANDBOXES) days.delete(days.keys().next().value!)
  }
  return d
}

const targetOf = (name: string) => { const owner = sandboxOwner(name); return { kind: 'sandbox', name, ...(owner ? { owner } : {}) } }
const where = (t: Target) => ({ host: t.host, ...(t.port !== undefined ? { port: t.port } : {}) })

/** One refusal of the gateway's or its DNS's; written when it is the day's first of that destination. Never throws. */
export function noteBlocked(name: string, t: Target, reason: Reason): void {
  try {
    const d = today(name)
    const key = `${t.host}|${t.port ?? ''}`
    if (d.written.size >= PER_DAY || d.written.has(key)) return
    d.written.add(key)
    void recordEvent({ action: 'egress.blocked', outcome: 'denied', channel: 'system', actor: SYSTEM, target: targetOf(name), detail: { ...where(t), reason } })
  } catch { /* the audit log never stops a refusal */ }
}

/** Whether one more egress.request of this sandbox is written today (and counts it). */
export function requestAllowance(name: string): boolean {
  const d = today(name)
  if (d.requests >= PER_DAY) return false
  d.requests++
  return true
}

/** A new request from inside the sandbox (http://egress.p9m): as the system, by: inside. reason: as seen.ts cleaned it. */
export function noteInsideRequest(name: string, t: Target, reason: string): void {
  try {
    if (!requestAllowance(name)) return
    void recordEvent({ action: 'egress.request', outcome: 'ok', channel: 'system', actor: SYSTEM, target: targetOf(name), detail: { host: t.port === undefined ? t.host : `${t.host}:${t.port}`, reason, by: 'inside' } })
  } catch { /* the audit log never stops a request */ }
}

/** The sandbox was deleted: a new one of the same name starts with its own counts. */
export function forgetBlocked(name: string): void {
  days.delete(name)
}
