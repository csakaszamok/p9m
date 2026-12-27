import { randomUUID } from 'crypto'
import { RefusedError } from './access'
import { incarnationOf } from '../executor/runs'
import { holdOf } from '../hold'
import { failHold } from '../holdWrite'
import type { Principal } from '../principal'

/**
 * A restore as a new sandbox, step by step: the executor prepares it (what the backup holds, the settings to make it with),
 * the web makes the sandbox with its own create (its quota, keys and creator token), the executor checks that sandbox is
 * the one made for this job and loads the backup's data into it. The web's steps may be retried or lost: each answers
 * from the job, never does its work twice. In memory: a job of an executor that restarts is gone, and a sandbox made for
 * it stays held and failed (its owner deletes it); nothing is discarded that the job cannot prove it made.
 */

export type JobPhase =
  /** Its backup is being looked at */
  | 'preparing'
  /** settings known: the web makes the sandbox */
  | 'prepared'
  /** The web made it, and it is the one held for this job */
  | 'created'
  /** Its data is being loaded */
  | 'committed'
  | 'done'
  | 'failed'

export interface RestoreJob {
  id: string
  /** The new sandbox's owner: only they see the job */
  owner: string
  /** Who asked for it, as their proof said: the web goes on with it as them, also once they signed out (executor/followUp.ts). Without: nobody does */
  by?: Principal
  backupId: string
  entryId: string
  /** The new one's raw name, and full name */
  raw: string
  name: string
  phase: JobPhase
  /** For POST /sandboxes, once prepared */
  settings?: Record<string, unknown>
  /** The sandbox's incarnation, once created */
  incarnation?: string
  /** Why it failed */
  message?: string
  /** When it was prepared: only a prepared job expires */
  preparedAt?: number
  /** Resolved once it is prepared, rejected when it fails before */
  prepared: Deferred<void>
  /** Resolved by its created, rejected when it expires or the web gives up */
  created: Deferred<void>
  /** Resolved by its commit */
  committed: Deferred<void>
}

export interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {}) // a job nobody waits on any more
  return { promise, resolve, reject }
}

/** At most this many jobs not yet done or failed */
export const MAX_UNFINISHED = 20
/** A prepared job whose sandbox the web has not made within this is given up */
export const PREPARED_FOR_MS = 3_600_000
/** Finished jobs are kept this long, for a web that asks how one went */
const KEPT_MS = 24 * 3_600_000

const jobs = new Map<string, RestoreJob>()
const finishedAt = new Map<string, number>()

/** NOT_FOUND 404, BUSY 409, INVALID 400 */
export const refused = (code: 'NOT_FOUND' | 'BUSY' | 'INVALID', message: string) => new RefusedError(code, message)

const unfinished = (j: RestoreJob) => j.phase !== 'done' && j.phase !== 'failed'

/** Prepared jobs past their time fail; finished ones past theirs are forgotten */
export function sweepJobs(now = Date.now()): void {
  for (const j of jobs.values()) {
    if (j.phase === 'prepared' && j.preparedAt !== undefined && now - j.preparedAt > PREPARED_FOR_MS) {
      failJob(j, 'The new sandbox was not made within an hour')
      j.created.reject(new Error(j.message))
    }
  }
  for (const [id, at] of finishedAt) if (now - at > KEPT_MS) { jobs.delete(id); finishedAt.delete(id) }
}

export function newJob(a: Pick<RestoreJob, 'owner' | 'backupId' | 'entryId' | 'raw' | 'name' | 'by'>): RestoreJob {
  sweepJobs()
  if ([...jobs.values()].filter(unfinished).length >= MAX_UNFINISHED) throw refused('BUSY', `There are ${MAX_UNFINISHED} restores as new under way already: try again once one is done`)
  const job: RestoreJob = { ...a, id: randomUUID(), phase: 'preparing', prepared: deferred(), created: deferred(), committed: deferred() }
  jobs.set(job.id, job)
  return job
}

/** The job, if it is this owner's: another's is not there (404) */
export function ownJob(owner: string, id: unknown): RestoreJob {
  sweepJobs()
  const job = typeof id === 'string' ? jobs.get(id) : undefined
  if (!job || job.owner !== owner) throw refused('NOT_FOUND', 'There is no such restore')
  return job
}

/** The job with this id, whoever's: for who may go on with it (executor/followUp.ts) */
export function jobById(id: string): RestoreJob | undefined {
  sweepJobs()
  return jobs.get(id)
}

/** The jobs that make a sandbox from the backups with this id for this owner, not yet finished */
export const makingFrom = (backupId: string, owner: string): string[] =>
  [...jobs.values()].filter(j => unfinished(j) && j.backupId === backupId && j.owner === owner).map(j => j.name)

/** Whether a sandbox is being made from the backups with this id, whoever asked for it */
export const restoringFrom = (backupId: string): boolean => [...jobs.values()].some(j => unfinished(j) && j.backupId === backupId)

/** A job for that sandbox name, not yet finished */
export const jobFor = (name: string): RestoreJob | undefined => [...jobs.values()].find(j => unfinished(j) && j.name === name)

/**
 * The job a create names (sandbox.create with restoreJob): only a prepared one, of that owner, for that name. Checked
 * by the executor itself, whoever asks for the create: a job id alone makes nothing
 */
export function jobToCreate(id: string, owner: string, name: string): RestoreJob {
  sweepJobs()
  const job = jobs.get(id)
  if (!job || job.owner !== owner) throw refused('NOT_FOUND', 'There is no such restore')
  if (job.name !== name) throw refused('INVALID', `This restore makes ${job.name}, not ${name}`)
  if (job.phase !== 'prepared') throw refused('BUSY', job.phase === 'failed' ? job.message ?? 'This restore failed' : 'This restore is not waiting for its sandbox')
  return job
}

export function failJob(job: RestoreJob, message: string): void {
  if (!unfinished(job)) return
  job.phase = 'failed'
  job.message = message.slice(0, 1000)
  finishedAt.set(job.id, Date.now())
  // Its sandbox made (the incarnation its create bound) and still held for it: held and failed from now on, whenever it
  // fails (expired, given up, refused), so it never looks like one being restored
  if (job.incarnation) {
    try {
      const hold = holdOf(job.name)
      if (hold?.restoreJob === job.id && !hold.failed && incarnationOf(job.name) === job.incarnation) failHold(job.name, job.message)
    } catch (err) { console.error(`[backup] ${job.name}: its hold not marked failed:`, err instanceof Error ? err.message : err) }
  }
  job.prepared.reject(new Error(job.message))
  job.created.reject(new Error(job.message))
  job.committed.reject(new Error(job.message))
}

export function finishJob(job: RestoreJob): void {
  job.phase = 'done'
  finishedAt.set(job.id, Date.now())
}

export function resetJobsForTests(): void { jobs.clear(); finishedAt.clear() }
