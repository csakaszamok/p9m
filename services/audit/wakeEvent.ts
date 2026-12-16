// sandbox.wake: what woke a sleeping sandbox (a web request, an SSH or TCP connection, the session watch). Recorded
// once per wake that really starts, when the start has ended; wakes other events name (sandbox.start, a terminal, a
// backup's resume) are not recorded again.
import { recordEvent } from './index'
import type { Actor, Channel, Detail } from './event'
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

/** Writes one sandbox.wake; never throws, never waits. ok: the start succeeded. */
export function recordWake(name: string, ok: boolean, cause: WakeCause): void {
  try {
    const owner = sandboxOwner(name)
    const detail: Detail = { by: cause.by }
    if (cause.address) detail.address = cause.address.slice(0, MAX_ADDRESS)
    if (cause.from) detail.from = cause.from
    const ua = cleanUserAgent(cause.userAgent)
    if (ua) detail.user_agent = ua
    void recordEvent({
      action: 'sandbox.wake', outcome: ok ? 'ok' : 'failed', channel: cause.channel, actor: cause.actor,
      ...(cause.ip && cause.ip !== 'unknown' ? { ip: cause.ip.slice(0, 100) } : {}),
      target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) },
      detail,
    })
  } catch { /* the audit log never gets in the way of a wake */ }
}

/** A start refused before anything started (the owner's limit, a backup's hold, a delete): no wake to record. */
export function refusedStart(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'LIMIT' || code === 'HELD' || code === 'BAD_SWAP'
}
