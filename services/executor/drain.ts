import fs from 'node:fs'
import path from 'node:path'
import { auditDir, auditOn, recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import type { AuditEvent, EventInput } from '../audit/event'
import { systemCaller } from './index'
import type { AuditCursor, Executor } from './ops'

/**
 * The web's side of the executor's audit log: every 5 s it drains what the executor wrote since its cursor and records
 * it again in its own log (the Audit page, AUDIT_SYSLOG), as it was, with the executor's seq in detail.executor_seq. The
 * cursor is kept after the events are written: a web restart goes on from there (one written just before a crash may
 * come twice; none is skipped). Events the executor wrote before its own restart and the web had not drained are in
 * the executor's log only: the web's log says so (audit.executor_gap).
 */

export const DRAIN_MS = 5000
const NO_CURSOR: AuditCursor = { boot: 'none', seq: 0 }

export const cursorFile = (): string => process.env.AUDIT_EXECUTOR_CURSOR ?? path.join(path.dirname(auditDir()), 'audit-executor-cursor.json')

/** The cursor kept; none yet (the first drain) is no problem, one that cannot be read or is damaged is: said in the log */
function readCursor(file: string): { cursor: AuditCursor; problem?: 'unreadable' | 'damaged' } {
  let text: string
  try { text = fs.readFileSync(file, 'utf8') } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { cursor: NO_CURSOR } : { cursor: NO_CURSOR, problem: 'unreadable' }
  }
  try {
    const c = JSON.parse(text) as AuditCursor
    if (typeof c?.boot === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(c.boot) && Number.isSafeInteger(c.seq) && c.seq >= 0) return { cursor: c }
  } catch { /* damaged */ }
  return { cursor: NO_CURSOR, problem: 'damaged' }
}

function writeCursor(file: string, c: AuditCursor): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** An event of the executor's, as the web records it again: what happened, not where it was written */
export function again(e: AuditEvent): EventInput {
  return {
    action: e.action, outcome: e.outcome, channel: e.channel, actor: e.actor,
    ...(e.status !== undefined ? { status: e.status } : {}),
    ...(e.ip !== undefined ? { ip: e.ip } : {}),
    ...(e.target !== undefined ? { target: e.target } : {}),
    ...(e.request !== undefined ? { request: e.request } : {}),
    detail: { ...(e.detail ?? {}), executor_seq: e.seq },
  }
}

/** One drain: what came is recorded, then the cursor kept. Whether there may be more at once */
/**
 * One drain: what came is recorded, then the cursor kept. Whether there may be more at once. seen: the executor's
 * start that answered. With the web's log on, the cursor moves only past what was written: at the first event that
 * could not be (a full disk), what came before it is kept and the drain fails (asked again, from that event). With
 * the log off nothing is kept, and nothing is waited for.
 */
export async function drainOnce(exec: Executor, file = cursorFile(), seen?: (boot: string) => void): Promise<boolean> {
  const { cursor: after, problem } = readCursor(file)
  if (problem) console.error(`[audit] the executor's cursor ${file} is ${problem}: drained from the oldest event the executor keeps, marked in the log`)
  const answer = await exec.call(systemCaller('audit'), 'audit.drain', { after })
  seen?.(answer.boot)
  const on = auditOn()
  const notWritten = (what: string) => new Error(`the web's audit log could not write ${what}: drained again from there`)
  if (answer.gap || problem) {
    const marked = await recordEvent({ action: 'audit.executor_gap', outcome: 'ok', channel: 'system', actor: SYSTEM,
      detail: { from_boot: after.boot, from_seq: after.seq, boot: answer.boot, ...(problem ? { cursor: problem } : {}) } })
    if (on && !marked) throw notWritten('the mark of a gap')
  }
  const seqs = Array.isArray(answer.seqs) && answer.seqs.length === answer.events.length ? answer.seqs : null
  for (let i = 0; i < answer.events.length; i++) {
    if (await recordEvent(again(answer.events[i])) || !on) continue
    // Kept up to the one before it; or, past a gap already marked, just before it (of the executor's new start)
    if (seqs && i > 0) writeCursor(file, { boot: answer.boot, seq: seqs[i - 1] })
    else if (seqs && (answer.gap || problem)) writeCursor(file, { boot: answer.boot, seq: seqs[0] - 1 })
    throw notWritten(`the executor's event ${seqs ? seqs[i] : i + 1}`)
  }
  if (answer.boot !== after.boot || answer.seq !== after.seq || problem) writeCursor(file, { boot: answer.boot, seq: answer.seq })
  return answer.events.length > 0
}

let timer: ReturnType<typeof setTimeout> | null = null

/** Drains every 5 s (at once again while there is more); an executor that does not answer is asked again later */
export function startExecutorDrain(exec: Executor, o: { everyMs?: number; file?: string; onBoot?: (boot: string) => Promise<void> } = {}): () => void {
  let stopped = false
  // The executor's start the web last told what it waits for (onBoot); a new start is told again, until it took it
  let told: string | null = null
  const tick = async () => {
    let more = false
    let boot: string | null = null
    try { more = await drainOnce(exec, o.file, b => { boot = b }) } catch (err) {
      console.error('[audit] the executor\'s events could not be drained:', err instanceof Error ? err.message : err)
    }
    if (boot && boot !== told && o.onBoot) {
      try { await o.onBoot(boot); told = boot } catch (err) {
        console.error('[executor] its new start could not be told the firewall (asked again):', err instanceof Error ? err.message : err)
      }
    }
    if (!stopped) timer = setTimeout(() => void tick(), more ? 0 : o.everyMs ?? DRAIN_MS)
  }
  timer = setTimeout(() => void tick(), 0)
  return () => { stopped = true; if (timer) clearTimeout(timer); timer = null }
}
