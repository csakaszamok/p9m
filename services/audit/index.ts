import { createAuditWriter } from './writer'
import type { AuditWriter } from './writer'
import { SYSTEM } from './event'
import type { AuditEvent, EventInput } from './event'
import { parseKeep, pruneAudit } from './retention'
import { AuditLimiter } from './limit'

export function auditDir(): string {
  return process.env.AUDIT_DIR ?? '/app/data/audit'
}

/** AUDIT_LOG is on unless it says off. */
export function auditOn(): boolean {
  return (process.env.AUDIT_LOG ?? '').trim().toLowerCase() !== 'off'
}

const RETRY_MS = 60_000

let writer: AuditWriter | null = null
// Events lost while the log could not be opened; the first write after it opens says so in an audit.gap event
let closed: { failedAt: number; from: string; to: string; count: number } | null = null

function openWriter(): AuditWriter | null {
  if (writer) return writer
  const now = Date.now()
  const when = new Date(now).toISOString()
  if (closed && now - closed.failedAt < RETRY_MS) { closed.to = when; closed.count++; return null }
  try {
    writer = createAuditWriter({ dir: auditDir(), onWrite: forward })
  } catch (err) {
    if (!closed) {
      try { console.error(`[audit] cannot open the log: ${err instanceof Error ? err.message : String(err)}`) } catch { /* never mind */ }
      closed = { failedAt: now, from: when, to: when, count: 1 }
    } else { closed.failedAt = now; closed.to = when; closed.count++ }
    return null
  }
  if (closed) {
    void writer.record({ action: 'audit.gap', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { from: closed.from, to: closed.to, lost: closed.count } })
    closed = null
  }
  return writer
}

/** Appends one event; null when the log is off or the write failed. Never rejects. */
export function recordEvent(input: EventInput): Promise<AuditEvent | null> {
  try {
    if (!auditOn()) return Promise.resolve(null)
    const w = openWriter()
    return w ? w.record(input) : Promise.resolve(null)
  } catch {
    return Promise.resolve(null)
  }
}

const limiter = new AuditLimiter(e => void recordEvent(e))

/**
 * For an event whose caller was not authenticated (anyone on the internet can cause one): written unless its address
 * and action, or all addresses together, are over their limit; then counted, and an audit.limited event says how many
 * (services/audit/limit.ts). `more` is asked only for one that is written. Never throws, never waits.
 */
export function recordUnauthenticated(input: EventInput, more?: () => Partial<EventInput>): void {
  try {
    if (auditOn()) limiter.record(input, more)
  } catch { /* the audit log never fails a request */ }
}

/** The newest seq and hash written; null when the log is off or cannot be opened. */
export function auditHead(): { seq: number; hash: string } | null {
  if (!auditOn()) return null
  return openWriter()?.head() ?? null
}

// Who hears of each event written: the web's syslog forwarder (forward.ts), the executor's journal (executor/audit.ts)
const hooks = new Set<(e: AuditEvent) => void>()

/** Called with every event the writer appends, its own audit.gap too. Only queues: it never waits. The undo. */
export function onAuditWrite(cb: (e: AuditEvent) => void): () => void {
  hooks.add(cb)
  return () => { hooks.delete(cb) }
}

function forward(e: AuditEvent): void {
  for (const cb of hooks) { try { cb(e) } catch { /* a hook never breaks the log */ } }
}

// Where the events are forwarded to, when they are (forward.ts says): the daily tick sends the head along then
let forwardingTo: () => string | null = () => null

/** The forwarder's: where it sends the events now, or null. Null itself: none */
export function setAuditForwarding(to: (() => string | null) | null): void {
  forwardingTo = to ?? (() => null)
}

export function setAuditWriterForTests(w: AuditWriter | null): void {
  writer = w
  closed = null
  limiter.reset()
}

const DAY_MS = 24 * 3_600_000
let timer: ReturnType<typeof setInterval> | null = null

/** Logs the newest seq and hash, then prunes the month files past AUDIT_KEEP, one audit.pruned event for each. Never throws. */
export function auditTick(now: Date = new Date()): void {
  try {
    const head = auditHead()
    if (!head) return                                           // the log cannot be opened: a pruned file would go unrecorded
    console.log(head.seq === 0 ? '[audit] head: empty' : `[audit] head: seq ${head.seq} hash ${head.hash}`)
    // Sent out with the events, so a hash is kept outside the file; with no collector the log line is enough
    if (forwardingTo()) void recordEvent({ action: 'audit.head', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { seq: head.seq, hash: head.hash } })
    for (const p of pruneAudit(auditDir(), parseKeep(process.env.AUDIT_KEEP).ms, now)) {
      void recordEvent({ action: 'audit.pruned', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { ...p } })
    }
  } catch (err) {
    try { console.error(`[audit] daily tick failed: ${err instanceof Error ? err.message : String(err)}`) } catch { /* never mind */ }
  }
}

/** Opens the log, runs the tick now and every 24 hours. */
export function startAudit(): void {
  if (!auditOn()) { console.log('[audit] off (AUDIT_LOG)'); return }
  const to = forwardingTo()
  if (to) console.log(`[audit] forwarding to ${to}`)
  auditTick()
  if (!timer) timer = setInterval(() => auditTick(), DAY_MS).unref()
}
