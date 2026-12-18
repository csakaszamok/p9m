import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import { sandboxOwner } from '../audit/owner'
import type { Reason } from './decide'
import type { Target } from './addresses'

/**
 * egress.blocked in the audit log: the first refusal of a destination per sandbox and day, at most 50 a day per
 * sandbox. A program in the sandbox makes up the destinations, so only what was written is remembered (at most 50 per
 * sandbox) and the sandboxes counted are capped too; the oldest is forgotten first.
 */
const PER_DAY = 50
const SANDBOXES = 10_000

const days = new Map<string, { day: string; written: Set<string> }>()

/** One refusal of the gateway's or its DNS's; written when it is the day's first of that destination. Never throws. */
export function noteBlocked(name: string, t: Target, reason: Reason): void {
  try {
    const day = new Date().toISOString().slice(0, 10)
    let d = days.get(name)
    if (!d || d.day !== day) {
      d = { day, written: new Set() }
      days.delete(name)
      days.set(name, d)
      while (days.size > SANDBOXES) days.delete(days.keys().next().value!)
    }
    const key = `${t.host}|${t.port ?? ''}`
    if (d.written.size >= PER_DAY || d.written.has(key)) return
    d.written.add(key)
    const owner = sandboxOwner(name)
    void recordEvent({
      action: 'egress.blocked', outcome: 'denied', channel: 'system', actor: SYSTEM,
      target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) },
      detail: { host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), reason },
    })
  } catch { /* the audit log never stops a refusal */ }
}

/** The sandbox was deleted: a new one of the same name starts with its own count. */
export function forgetBlocked(name: string): void {
  days.delete(name)
}
