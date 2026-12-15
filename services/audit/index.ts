import { createAuditWriter } from './writer'
import type { AuditWriter } from './writer'
import { SYSTEM } from './event'
import type { AuditEvent, EventInput } from './event'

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
    writer = createAuditWriter({ dir: auditDir() })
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

/** The newest seq and hash written; null when the log is off or cannot be opened. */
export function auditHead(): { seq: number; hash: string } | null {
  if (!auditOn()) return null
  return openWriter()?.head() ?? null
}

export function setAuditWriterForTests(w: AuditWriter | null): void {
  writer = w
  closed = null
}
