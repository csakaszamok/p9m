import fs from 'node:fs'
import path from 'node:path'
import { auditDir, recordEvent } from '../audit/index'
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

function readCursor(file: string): AuditCursor {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as AuditCursor
    return typeof c?.boot === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(c.boot) && Number.isSafeInteger(c.seq) && c.seq >= 0 ? c : NO_CURSOR
  } catch { return NO_CURSOR }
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
export async function drainOnce(exec: Executor, file = cursorFile()): Promise<boolean> {
  const after = readCursor(file)
  const answer = await exec.call(systemCaller('audit'), 'audit.drain', { after })
  if (answer.gap) await recordEvent({ action: 'audit.executor_gap', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { from_boot: after.boot, from_seq: after.seq, boot: answer.boot } })
  for (const e of answer.events) await recordEvent(again(e))
  if (answer.boot !== after.boot || answer.seq !== after.seq) writeCursor(file, { boot: answer.boot, seq: answer.seq })
  return answer.events.length > 0
}

let timer: ReturnType<typeof setTimeout> | null = null

/** Drains every 5 s (at once again while there is more); an executor that does not answer is asked again later */
export function startExecutorDrain(exec: Executor, o: { everyMs?: number; file?: string } = {}): () => void {
  let stopped = false
  const tick = async () => {
    let more = false
    try { more = await drainOnce(exec, o.file) } catch (err) {
      console.error('[audit] the executor\'s events could not be drained:', err instanceof Error ? err.message : err)
    }
    if (!stopped) timer = setTimeout(() => void tick(), more ? 0 : o.everyMs ?? DRAIN_MS)
  }
  timer = setTimeout(() => void tick(), 0)
  return () => { stopped = true; if (timer) clearTimeout(timer); timer = null }
}
