import { onAuditWrite, recordEvent, recordUnauthenticated } from '../audit/index'
import { ANONYMOUS, outcomeOf, SYSTEM } from '../audit/event'
import type { Actor, AuditEvent, EventInput, Via } from '../audit/event'
import { createJournal, type Journal } from './journal'
import { sandboxName } from '../naming'
import { ownerOfSandbox } from '../sandboxPaths'
import type { AuditCursor, Handler } from './ops'
import type { CallRecord } from './server'

/**
 * The executor's own audit log, apart from the web's (its AUDIT_DIR: data/executor/audit), with the same hash chain
 * (scripts/verify-audit.mjs checks it). Every event written there also goes into a journal of its own, which the web
 * drains (audit.drain, services/executor/drain.ts) into its log, so they reach the Audit page and AUDIT_SYSLOG: the
 * executor has no network. A drain is a read, never an event: it makes nothing for the next drain.
 */

/** What only reads: recorded only when refused (a list every second would be most of the log) */
export const READ_OPS: ReadonlySet<string> = new Set([
  'host.info', 'host.webNetworks', 'sandboxes.list', 'archive.owners', 'storage.owners', 'archive.list', 'sandbox.state', 'sandbox.busy', 'sandbox.stats', 'sandbox.usage', 'sandbox.disk',
  'sandbox.lastPrune', 'sandbox.wakeEnded', 'egress.dropped', 'egress.gatewayStarted', 'files.list', 'files.readText', 'files.download',
  'backup.config', 'backup.view', 'backup.brief', 'backup.overview', 'backup.page', 'backup.restoreJob',
  'inner.apps', 'inner.containers', 'inner.volumes', 'inner.working', 'inner.logs', 'events.drain', 'sandbox.removalPending', 'audit.drain', 'sandbox.shellResize', 'sandbox.shellExit', 'names.removed', 'registry.usage', 'registry.gone',
  // Not a read, but only what the web saw a running sandbox show, kept for while it sleeps: as often as its apps change
  'sandbox.remember',
  // Asked with every read of a sandbox's details, by nobody's wish: it looks at most once a minute and keeps what it saw
  'claudeLogin.refresh',
  // With each connection to a sandbox's Docker through p9m-gateway, which logs it: some clients try a sleeping one all the time
  'dockerKeys.forGateway',
  // recordTokens says which of them are worth an event
  'registry.token',
])

/** What looks at every sandbox, once a minute or at each start, and seldom has anything to do: that a call of it did nothing */
export const didNothing = (op: string, answer: unknown): boolean =>
  (op === 'timers.restartCompanions' && (answer as { stopped: string[] }).stopped.length === 0) ||
  ((op === 'sandbox.setAuthorizedKeys' || op === 'claudeCode.keys') && (answer as { removed?: number }).removed === 0)

/** Answered by a sandbox's own Docker */
const INNER_LISTS: ReadonlySet<string> = new Set(['inner.apps', 'inner.containers', 'inner.volumes', 'inner.working'])

const VIAS: readonly Via[] = ['session', 'token', 'admin-token', 'user-session', 'one-time', 'registry-password']
const cut = (s: string) => s.length > 512 ? `${s.slice(0, 511)}…` : s

/** The event of one call, or null for one that only read, or found nothing to do */
export function auditOfCall(r: CallRecord): EventInput | null {
  if ((READ_OPS.has(r.op) || r.didNothing) && r.status < 400) return null
  // Nor when a sandbox's Docker does not answer: nobody was refused, and it is asked again every 10 s, by an open tab every 2 s
  if (INNER_LISTS.has(r.op) && r.status >= 500) return null
  return eventOf(r)
}

function eventOf(r: Omit<CallRecord, 'ms'>): EventInput {
  const c = r.caller
  const system = c?.role === 'system' ? c : null
  const actor: Actor = !c ? ANONYMOUS : c.role === 'system' ? SYSTEM : {
    sub: c.sub, role: c.role,
    ...(VIAS.includes(c.via as Via) ? { via: c.via as Via } : {}),
    ...(c.tokenId ? { token_id: c.tokenId } : {}),
    ...(c.sandbox ? { scope: c.sandbox } : {}),
  }
  const detail = { ...(r.rule ? { rule: cut(r.rule) } : {}), ...(system ? { task: system.task } : {}), ...(r.container ? { container: r.container } : {}) }
  return {
    action: `executor.${r.op}`,
    outcome: r.status === 101 ? 'ok' : outcomeOf(r.status),
    status: r.status,
    channel: system ? 'system' : 'api',
    actor,
    ...(r.target ? { target: { kind: 'sandbox', name: r.target } } : {}),
    ...(r.requestId ? { request: r.requestId } : {}),
    ...(Object.keys(detail).length ? { detail } : {}),
  }
}

/** The server's onCall: one event for each call that changed something or was refused */
export function recordCall(r: CallRecord): void {
  try {
    const e = auditOfCall(r)
    if (!e) return
    // Refused before it was known who it is: limited, for a web that was broken into could fill the log with them
    if (r.caller) void recordEvent(e)
    else recordUnauthenticated(e)
  } catch { /* the audit log never fails a call */ }
}

/**
 * registry.token with its events: one for each repository a token may change, and one for a refused password or push. Tokens
 * that only pull are none (several to a pull, and it changes nothing). A user name that is no sandbox's is not written:
 * it may be a token typed in the wrong place.
 */
export function recordTokens(handler: Handler<'registry.token'>, o: { ownerOf?: (name: string) => string | null } = {}): Handler<'registry.token'> {
  const ownerOf = o.ownerOf ?? ownerOfSandbox
  return async (caller, args, opts) => {
    const out = await handler(caller, args, opts)
    try {
      const user = args.password?.user
      const sandbox = user === undefined ? null : sandboxName(user)
      const event = (status: number) => ({
        ...eventOf({ op: 'registry.token', caller, requestId: opts?.requestId ?? null, status }),
        // With a sandbox's right password
        ...(sandbox !== null && !('refused' in out && out.refused !== 'full') ? { channel: 'api' as const, actor: { sub: ownerOf(sandbox) ?? user!, via: 'registry-password' as const, scope: sandbox } } : {}),
      })
      // The web asks again in a moment
      if ('refused' in out && out.refused === 'counting') return out
      if ('refused' in out && out.refused === 'full') {
        void recordEvent({ ...event(413), detail: { refused: 'full', repository: out.repo } })
        return out
      }
      if ('refused' in out) {
        // Whose it is only for one that is written: a name that is no sandbox's takes a look through every folder
        recordUnauthenticated({ ...event(out.refused === 'too many' ? 429 : 401), channel: 'api', actor: ANONYMOUS, detail: { refused: out.refused } },
          () => sandbox !== null && ownerOf(sandbox) !== null ? { actor: { sub: user!, via: 'registry-password' } } : {})
        return out
      }
      for (const a of out.access) {
        if (a.type !== 'repository' || a.actions.every(x => x === 'pull')) continue
        void recordEvent({ ...event(200), detail: { repository: a.name, actions: a.actions.join(',') } })
      }
    } catch { /* the audit log never fails a call */ }
    return out
  }
}

/** One drain's events, at most */
export const DRAIN_MAX = 500
const DRAIN_BYTES = 1024 * 1024
/** A cursor of nothing yet: the web's first drain */
export const NO_CURSOR: AuditCursor = { boot: 'none', seq: 0 }

interface Kept { e: AuditEvent }

/** The executor's journal of its audit events, and the two operations the web and the admin's scripts call */
export function startExecutorAudit(o: { dir: string; segmentBytes?: number; segments?: number }): {
  journal: Journal<Kept>
  ops: { 'audit.drain': Handler<'audit.drain'>; 'audit.event': Handler<'audit.event'> }
  stop(): Promise<void>
} {
  const journal = createJournal<Kept>({ dir: o.dir, segmentBytes: o.segmentBytes ?? 1024 * 1024, segments: o.segments ?? 10 })
  const undo = onAuditWrite(e => { journal.append({ e }) })

  const drain: Handler<'audit.drain'> = async (_caller, { after }) => {
    const mine = after.boot === journal.boot
    let read = await journal.read(mine ? after : null, DRAIN_MAX, DRAIN_BYTES)
    // Of another start, or older than what is kept: from the oldest kept, and the web says so in its log
    const gap = 'gap' in read || (!mine && after.boot !== NO_CURSOR.boot)
    if ('gap' in read) read = await journal.read(null, DRAIN_MAX, DRAIN_BYTES)
    const events = 'gap' in read ? [] : read.events
    const last = events.at(-1)
    const seq = last ? last.seq : mine && !('gap' in read) ? after.seq : (journal.oldest()?.seq ?? journal.head().seq + 1) - 1
    return { boot: journal.boot, seq, events: events.map(k => k.e), seqs: events.map(k => k.seq), ...(gap ? { gap: true as const } : {}) }
  }

  // An admin's script reports its work (the admin only: checks.ts)
  const event: Handler<'audit.event'> = async (_caller, { event: input }) => { await recordEvent({ ...input, channel: 'script' }) }

  return { journal, ops: { 'audit.drain': drain, 'audit.event': event }, stop: async () => { undo(); await journal.close() } }
}
