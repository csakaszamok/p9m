import { executor } from './executor'
import type { Executor, OpIn } from './executor/ops'
import type { Principal } from './principal'
import { createSandboxRequest } from './sandboxCreate'

/**
 * A restore, as the web asks for it. In place: the executor does it all. As a new sandbox: the executor prepares a job
 * (services/backup/restoreJobs.ts) and the web makes the sandbox with its own create, as the person who asked (their
 * quota, keys and creator token), held for that job from its first moment; then it tells the executor, which loads the
 * backup's data. How it went is noted with the backup (lastRestore), by the executor.
 */
export async function askRestore(p: Principal, args: OpIn<'backup.restore'>, exec: Executor = executor()): Promise<{ name: string }> {
  const { name, jobId } = await exec.call(p, 'backup.restore', args)
  if (jobId) void driveRestore(p, jobId, name, exec)
  return { name }
}

export interface DriveOpts { pollMs?: number; waitMs?: number; tries?: number; create?: typeof createSandboxRequest }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** A step the executor may not have answered (it was busy, or its answer was lost): each answers from the job */
async function again<T>(work: () => Promise<T>, tries: number, pauseMs: number): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await work() } catch (err) {
      if (i >= tries || (err as { code?: unknown }).code !== undefined) throw err // a refusal is an answer
      await sleep(pauseMs)
    }
  }
}

/** The web's steps of a restore as new; never throws */
export async function driveRestore(p: Principal, jobId: string, name: string, exec: Executor = executor(), o: DriveOpts = {}): Promise<void> {
  const { pollMs = 1000, waitMs = 16 * 60_000, tries = 5, create = createSandboxRequest } = o
  const abandon = (message: string) => exec.call(p, 'backup.restoreAbandon', { jobId, message }).catch((err: unknown) => console.error(`[backup] ${name}: its restore not given up:`, textOf(err)))
  try {
    // Its backup is looked at first (the storage may be slow): then the settings to make it with
    const until = Date.now() + waitMs
    let view = await again(() => exec.call(p, 'backup.restoreJob', { jobId }), tries, pollMs)
    while (view.phase === 'preparing') {
      if (Date.now() > until) return void await abandon('The backup was not looked at in time')
      await sleep(pollMs)
      view = await again(() => exec.call(p, 'backup.restoreJob', { jobId }), tries, pollMs)
    }
    if (view.phase !== 'prepared' || !view.settings) return // failed: the executor noted why
    let made: Response
    try { made = await create(p, view.settings, { restoreJob: jobId }) } catch (err) {
      return void await abandon(`${textOf(err)}. The name ${name} may be taken now: if that sandbox is there, delete it`)
    }
    if (!made.ok) {
      const { error = `${name} could not be made` } = await made.json().catch(() => ({})) as { error?: string }
      // Below 500 it was refused (the quota, a name taken); above, it may be there half made
      return void await abandon(made.status >= 500 ? `${error}. The name ${name} may be taken now: if that sandbox is there, delete it` : error)
    }
    await again(() => exec.call(p, 'backup.restoreCreated', { jobId, name }), tries, pollMs)
    await again(() => exec.call(p, 'backup.restoreCommit', { jobId }), tries, pollMs)
  } catch (err) {
    console.error(`[backup] ${name}: its restore as new stopped:`, textOf(err))
    await abandon(textOf(err))
  }
}
