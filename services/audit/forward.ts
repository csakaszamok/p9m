import { SYSTEM } from './event'
import type { AuditEvent } from './event'
import { onAuditWrite, recordEvent, setAuditForwarding } from './index'
import { createForwarder, parseSyslogUrl } from './syslog'
import type { Forwarder, SyslogTarget } from './syslog'

/**
 * Sends every audit event to AUDIT_SYSLOG: the web's alone (it has the network; the executor has none, and its events
 * reach the web's log, and so the collector, by the audit drain). Importing this module turns it on.
 */

// AUDIT_SYSLOG, read at each write so a test can change it; the forwarder is made again only when it changes
let fwd: { raw: string; f: Forwarder | null } | null = null

function syslogTarget(): SyslogTarget | null {
  const t = parseSyslogUrl(process.env.AUDIT_SYSLOG)
  return t && !('error' in t) ? t : null
}

function forwarder(): Forwarder | null {
  const raw = (process.env.AUDIT_SYSLOG ?? '').trim()
  if (fwd?.raw === raw) return fwd.f
  fwd?.f?.close()
  const target = syslogTarget()
  const f = target ? createForwarder(target, {
    onGap: (from_seq, to_seq, partial) => void recordEvent({
      action: 'audit.forward_gap', outcome: 'ok', channel: 'system', actor: SYSTEM,
      detail: { from_seq, to_seq, ...(partial ? { partial: true } : {}) },   // partial: some events inside may have been sent
    }),
  }) : null
  fwd = { raw, f }
  return f
}

// Every event the writer appends, its own audit.gap and audit.recovered too. Only queues: never waits.
onAuditWrite((e: AuditEvent) => { forwarder()?.send(e) })
setAuditForwarding(() => syslogTarget() ? (process.env.AUDIT_SYSLOG ?? '').trim() : null)

/** Closes the syslog connection (tests, shutdown). */
export function stopAuditForwarding(): void {
  fwd?.f?.close()
  fwd = null
}
