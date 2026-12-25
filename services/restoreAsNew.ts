import { RefusedError } from './backup/access'
import { executor, systemCaller } from './executor'
import type { Executor, OpIn } from './executor/ops'
import type { Principal } from './principal'
import { createSandboxRequest } from './sandboxCreate'

/**
 * A restore, as the web asks for it. In place: the executor does it all. As a new sandbox: the executor prepares a job
 * (services/backup/restoreJobs.ts) and the web makes the sandbox with its own create, as the person who asked (their
 * quota, keys and creator token), held for that job from its first moment; then it tells the executor, which loads the
 * backup's data. How it went is noted with the backup (lastRestore), by the executor. Each step after the first is a
 * follow-up (executor/followUp.ts): the executor knows whose restore it is, and it goes on when they sign out meanwhile.
 */
export async function askRestore(p: Principal, args: OpIn<'backup.restore'>, exec: Executor = executor()): Promise<{ name: string }> {
  const { name, jobId } = await exec.call(p, 'backup.restore', args)
  if (jobId) void driveRestore(p, jobId, name, exec)
  return { name }
}

export interface DriveOpts { pollMs?: number; waitMs?: number; tries?: number; create?: typeof createSandboxRequest }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** The executor's own answers that refuse (a rule, not a lost answer). A socket's error code (ECONNRESET) is none */
const REFUSALS = new Set(['OFF', 'NOT_FOUND', 'NO_BACKUP', 'NOT_ALLOWED', 'CONSENT_REQUIRED', 'INVALID', 'BUSY', 'UNAVAILABLE'])
export function isRefusal(err: unknown): boolean {
  if (err instanceof RefusedError) return true
  // The executor's own refusals (ExecutorError) carry their HTTP status
  const e = err as { code?: unknown; status?: unknown }
  return (typeof e?.code === 'string' && REFUSALS.has(e.code)) || (typeof e?.status === 'number' && e.status >= 400 && e.status < 500)
}

/** A step the executor may not have answered (it was busy, or its answer was lost): each answers from the job, so it is
 * asked again, up to tries; a refusal is an answer */
async function again<T>(work: () => Promise<T>, tries: number, pauseMs: number): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await work() } catch (err) {
      if (i >= tries || isRefusal(err)) throw err
      await sleep(pauseMs)
    }
  }
}

/** What the executor takes as a restore's reason to give up (wire.ts: no NUL, at most 2000): any diagnostic fits */
export const ABANDON_MAX = 2000
export function abandonMessage(text: string): string {
  const clean = text.replace(/\u0000/g, '') || 'The restore could not go on'
  return clean.length > ABANDON_MAX ? `${clean.slice(0, ABANDON_MAX - 1)}…` : clean
}

/** The web's steps of a restore as new; never throws */
export async function driveRestore(p: Principal, jobId: string, name: string, exec: Executor = executor(), o: DriveOpts = {}): Promise<void> {
  const { pollMs = 1000, waitMs = 16 * 60_000, tries = 5, create = createSandboxRequest } = o
  const abandon = (message: string) => exec.call(systemCaller('follow-up'), 'backup.restoreAbandon', { jobId, message: abandonMessage(message) }).catch((err: unknown) => console.error(`[backup] ${name}: its restore not given up:`, textOf(err)))
  const over = () => exec.call(systemCaller('follow-up'), 'backup.restoreJob', { jobId }).then(v => v.phase === 'done' || v.phase === 'failed', () => false)
  try {
    // Its backup is looked at first (the storage may be slow): then the settings to make it with
    const until = Date.now() + waitMs
    let view = await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreJob', { jobId }), tries, pollMs)
    while (view.phase === 'preparing') {
      if (Date.now() > until) return void await abandon('The backup was not looked at in time')
      await sleep(pollMs)
      view = await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreJob', { jobId }), tries, pollMs)
    }
    if (view.phase !== 'prepared' || !view.settings) return // failed: the executor noted why
    // Made once, never again: a create's answer that is lost or a failure is not a refusal, so the executor is asked
    // whether the sandbox made for this job is there (it knows it by its hold and the incarnation its create bound)
    let unsure: string | null = null
    try {
      const made = await create(p, view.settings, { restoreJob: jobId })
      if (!made.ok) {
        const { error = `${name} could not be made` } = await made.json().catch(() => ({})) as { error?: string }
        // Below 500 it was refused (the quota, a name taken): nothing was made
        if (made.status < 500) return void await abandon(error)
        unsure = error
      }
    } catch (err) { unsure = textOf(err) }
    // Unsure: its create may still be under way in the executor (the web stopped waiting): asked once it is over
    if (unsure !== null) {
      let now = await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreJob', { jobId }), tries, pollMs)
      while (now.making && Date.now() <= until) {
        await sleep(pollMs)
        now = await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreJob', { jobId }), tries, pollMs)
      }
    }
    try { await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreCreated', { jobId, name }), tries, pollMs) } catch (err) {
      if (unsure === null || !isRefusal(err)) throw err
      // Not the job's (not made, or made half way without its hold): never cleaned up by name
      return void await abandon(`${unsure}. The name ${name} may be taken now: if that sandbox is there, delete it`)
    }
    await again(() => exec.call(systemCaller('follow-up'), 'backup.restoreCommit', { jobId }), tries, pollMs)
  } catch (err) {
    // Over meanwhile (an answer that was lost, or it failed there): the executor noted how it went
    if ((err as { status?: unknown } | null)?.status === 403 && await over()) return
    console.error(`[backup] ${name}: its restore as new stopped:`, textOf(err))
    await abandon(textOf(err))
  }
}
