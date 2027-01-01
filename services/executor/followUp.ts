import type { Principal } from '../principal'
import { parseCpus, parseDiskLimit, parseMemory, type Limits } from '../resources'
import { normalizeDeepSleepAfter, normalizeIdleTimeout } from '../sleepSettings'
import { ExecutorError } from './errors'
import type { OpIn, OpName } from './ops'
import { incarnationOf } from './runs'
import { jobById, type RestoreJob } from '../backup/restoreJobs'
import { templateForData } from '../retiredTemplates'

/**
 * What the web may still do for a person whose proof is over: the last steps of something they asked for with one. Only
 * the executor opens such a job, after an operation with a proof; each is for one sandbox and one person, and what is
 * done in it is done as them, with their checks. Two kinds: how long a create took (openCreate), and a restore as new,
 * whose job (services/backup/restoreJobs.ts) keeps who asked for it. In memory: after a restart of the executor there is
 * none, so a create's time is not kept, and a sandbox made for a restore stays held for its owner to delete.
 */

/** A create's end is told within this, or never */
export const CREATED_WITHIN_MS = 30 * 60_000

interface Made { by: Principal; incarnation: string; until: number }
const made = new Map<string, Made>()

const refused = (rule: string) => new ExecutorError(403, `follow-up: ${rule}`)

/** After a sandbox.create: sandbox.created is still to come, once, for the sandbox just made. One a name: a new one takes its place */
export function openCreate(name: string, by: Principal): void {
  const now = Date.now()
  for (const [n, m] of made) if (m.until <= now) made.delete(n)
  made.delete(name)
  const incarnation = incarnationOf(name)
  if (!incarnation) return
  // A creator token reaches what it made; its proof was from before it made this one
  made.set(name, { by: by.creator ? { ...by, creator: [...by.creator, name] } : by, incarnation, until: now + CREATED_WITHIN_MS })
}

function ofCreate(name: string, incarnation: string): Principal {
  const m = made.get(name)
  // Of an earlier one of its name, deleted since: what is open is the new one's, and stays
  if (m && m.incarnation !== incarnation) throw refused('no create of it just ended')
  made.delete(name)
  // Deleted, or another one of its name since
  if (!m || m.until <= Date.now() || incarnationOf(name) !== m.incarnation) throw refused('no create of it just ended')
  return m.by
}

const over = (j: RestoreJob) => j.phase === 'done' || j.phase === 'failed'

/** A create for a restore: once, exactly what the executor itself read in the backup (its limits: limitsOfJob) */
function createProblem(job: RestoreJob, a: OpIn<'sandbox.create'>): string | null {
  const s = job.settings
  if (job.phase !== 'prepared' || !s) return 'this restore is not waiting for its sandbox'
  if (job.incarnation) return "this restore's sandbox was made already"
  if (a.owner !== job.owner) return "owner: not the restore's"
  if (a.rawName !== job.raw) return "rawName: not the restore's"
  // The web makes one of a template removed since from the empty one (sandboxCreate.ts)
  if (a.template !== (templateForData(String(s.template)) ?? s.template)) return "template: not the restore's"
  if (a.runtime !== s.runtime) return "runtime: not the restore's"
  if (a.idleTimeout !== (s.idle_timeout === undefined ? undefined : normalizeIdleTimeout(s.idle_timeout))) return "idleTimeout: not the restore's"
  if (a.deepSleepAfter !== (s.deep_sleep_after === undefined ? undefined : normalizeDeepSleepAfter(s.deep_sleep_after))) return "deepSleepAfter: not the restore's"
  if (a.disk !== (s.disk === undefined ? undefined : parseDiskLimit(s.disk) ?? NaN)) return "disk: not the restore's"
  if (a.innerStack) return 'innerStack: a restore makes none'
  // Its owner's own keys come in their signed statement; any other would be a way in
  if (a.sshKeys !== undefined) return 'sshKeys: a restore adds none'
  if (a.mounts !== undefined) return 'mounts: a restore has none'
  return null
}

function jobOf(id: unknown): RestoreJob & { by: Principal } {
  const job = typeof id === 'string' ? jobById(id) : undefined
  if (!job?.by) throw refused('there is no such restore')
  return job as RestoreJob & { by: Principal }
}

/** Whose job it is; throws ExecutorError(403) when none is open */
export function followUpCaller(op: OpName, args: unknown): Principal {
  const a = args as { name: string; incarnation: string; jobId?: string }
  switch (op) {
    case 'sandbox.created': return ofCreate(a.name, a.incarnation)
    case 'sandbox.create': {
      const create = args as OpIn<'sandbox.create'>
      const job = jobOf(create.restoreJob)
      const problem = createProblem(job, create)
      if (problem) throw refused(problem)
      return job.by
    }
    // How it went may be asked afterwards too: the web's driver ends by it
    case 'backup.restoreJob': return jobOf(a.jobId).by
    case 'backup.restoreCreated': case 'backup.restoreCommit': case 'backup.restoreAbandon': {
      const job = jobOf(a.jobId)
      if (over(job)) throw refused('this restore is over')
      return job.by
    }
    default: throw refused(`not ${op}`)
  }
}

/** The limits a restore's sandbox is made with: its backup's, or the server's own */
export function limitsOfJob(id: unknown, server: Limits): Limits {
  const s = jobOf(id).settings ?? {}
  return { cpus: s.cpus === undefined ? server.cpus : parseCpus(s.cpus) ?? NaN, memory: s.memory === undefined ? server.memory : parseMemory(s.memory) ?? NaN }
}

export function resetFollowUpsForTests(): void { made.clear() }
