import { titleIn } from '../title'
import fs from 'fs'
import { getSandboxState, type SandboxMeta, type SandboxState } from '../docker'
import { formatDuration } from '../duration'
import { HeldError, holdIn, holdOf, resumingIn, resumingOf, type Hold } from '../hold'
import { failHold, holdSandbox, ranSinceHeld, releaseHold, resumeDone, wakeAfterHold } from '../holdWrite'
import { parseComposeText } from '../composeCache'
import { composeStop } from '../compose'
import { assertOwnHolder, volumesToSave } from '../executor/systemBase'
import { keepPlace } from '../wakingMarks'
import { isRemoving, refuseIfRemoving } from '../removing'
import { ownDiskLimitOf } from '../diskUsage'
import { limitsOf } from '../resourceSettings'
import { sandboxStates } from '../executor/list'
import { addPaused, pausing } from '../executor/pausedList'
import { sandboxOps } from '../executor/sandboxOps'
import { QUIET_WAIT_MS, QuietTimeoutError, waitQuiet } from './quiet'
import { writeSandboxFileAtomic } from '../sandboxFs'
import { identityOf } from '../sandboxIdentity'
import { listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { sleepSettingsOf } from '../sleepSettings'
import { p9mVersion } from '../version'
import { backupConfig, type BackupConfig } from './config'
import { GRACE_MS, orAbort, within } from './limit'
import { restic, type Restic } from './restic'
import { addUnwanted, backupState, FOREIGN_TEXT, MANIFEST_FILE, type BackupEntry, type BackupState } from './state'
import { changeBackupState } from './stateWrite'

/**
 * One backup of one sandbox. Above all the sandbox comes back: nothing is stopped before the storage has answered, no
 * wait while it is stopped outlasts BACKUP_MAX_STOP, and if Purgatorium itself stops, hold.json says what to start.
 */

/** What a backup works with; tests replace it. */
export interface RunDeps {
  config: BackupConfig
  restic: Restic
  sandbox: (name: string) => Promise<Pick<SandboxMeta, 'owner' | 'runtime' | 'template' | 'status'> | undefined>
  /** Its container; null without one */
  state: (name: string) => Promise<Pick<SandboxState, 'status' | 'startedAt'> | null>
  volumes: (name: string) => Promise<string[]>
  /** For the hold of that time (Hold.since); one that ran is not stopped after stopBefore (TooLateError) */
  stop: (name: string, heldSince: string, stopBefore?: Date) => Promise<void>
  /** kept: past the limits, since its place was kept; otherwise within them */
  resume: (name: string, kept: boolean) => Promise<void>
}

export const SAFETY_MS = 7 * 24 * 3_600_000
const AHEAD_LIMIT_MS = 24 * 3_600_000
/** Before it is stopped: for the storage to answer, and Docker */
const PREPARE_LIMIT_MS = 15 * 60_000
const RESUME_TRIES = 3
const RESUME_PAUSE_MS = 5000
const RESUME_LIMIT_MS = 5 * 60_000
/** For a delete: restic's container stops, and the devices in a large volume are removed */
const CANCEL_LIMIT_MS = 15 * 60_000
const CLEANUP_LIMIT_MS = 60_000
const CLEANUP_RETRY_MS = 60_000
// setTimeout fires at once for a longer time
const MAX_TIMER_MS = 2 ** 31 - 1

/** Its start announces itself: the web opens its session from that (services/executorEvents.ts). Not while the whole
 * server is being stopped (pause.ts): on its list, the next start wakes it */
export const resumeHeld: RunDeps['resume'] = async (name, kept) => {
  if (pausing()) addPaused([name])
  else if (kept) await sandboxOps.resumeSandbox(name)
  else await sandboxOps.startSandbox(name)
}

/** Stopped for its hold: not on purpose, so without what a Stop leaves. Only once the web has stopped its session probes
 * (quiet.ts); its route goes after the stop's event, its probes come back with the hold's end */
export const stopHeld: RunDeps['stop'] = async (name, heldSince, stopBefore) => {
  // Not (or no longer) this hold: the stop of that hold does nothing, and says so
  const mine = () => holdOf(name)?.since === heldSince
  if (mine()) {
    // A running one's stop has a window: the wait for quiet ends with it, and it is looked at again after the wait
    const until = holdOf(name)?.wasRunning ? stopBefore?.getTime() : undefined
    const quiet = await waitQuiet(name, heldSince, until === undefined ? QUIET_WAIT_MS : Math.max(0, Math.min(QUIET_WAIT_MS, until - Date.now())))
    if (mine() && until !== undefined && Date.now() > until) throw new TooLateError('It could not be stopped in time: the web did not stop its session probes before the end of its window')
    if (!quiet && mine()) throw new QuietTimeoutError(name)
  }
  await sandboxOps.stopSandbox(name, heldSince)
}

export function withDefaults(deps: Partial<RunDeps>): RunDeps {
  const config = deps.config ?? backupConfig()
  if (!config) throw new Error('Backups are off on this server')
  return {
    config,
    restic: deps.restic ?? restic(config),
    sandbox: deps.sandbox ?? (async name => (await sandboxStates()).find(s => s.name === name)),
    state: deps.state ?? getSandboxState,
    volumes: deps.volumes ?? volumesToSave,
    stop: deps.stop ?? stopHeld,
    resume: deps.resume ?? resumeHeld,
  }
}

export { QuietTimeoutError }
export const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

// BusyError (something else is done with it) and TooLateError (it runs, its time to stop has passed): in errors.ts
export { BusyError, TooLateError } from './errors'
import { BusyError, TooLateError } from './errors'
/** Whether that is what err says. */
export const isBusy = (name: string, err: unknown): boolean => err instanceof BusyError || err instanceof HeldError || isRemoving(name)


// ---- One at a time per sandbox

export interface Job {
  kind: 'ahead' | 'stopped' | 'restore'
  abort: AbortController
  /** Not to be started again: it is being deleted */
  cancelled: boolean
  /** What changes the sandbox and may be left to itself (stillUsing): the job is not over before that */
  using: Set<Promise<unknown>>
  /** When it no longer uses the sandbox */
  letGo: Promise<void>
  ended?: true
  /** Of a restore: the upload ahead that was under way, and goes on beside it */
  upload?: Job
}

const jobs = new Map<string, Job>()

/** Backups and restores alike. Only a restore begins during another: an upload ahead. */
export async function asJob<T>(name: string, kind: Job['kind'], work: (job: Job) => Promise<T>): Promise<T> {
  refuseIfRemoving(name)
  const other = jobs.get(name)
  if (other && (kind !== 'restore' || other.kind !== 'ahead')) throw new BusyError(`${name} is being ${other.kind === 'restore' ? 'restored' : 'backed up'} already`)
  let free!: () => void
  const letGo = new Promise<void>(r => { free = r })
  const job: Job = { kind, abort: new AbortController(), cancelled: false, using: new Set(), letGo, upload: other }
  jobs.set(name, job)
  const over = () => {
    job.ended = true
    if (jobs.get(name) === job) {
      if (job.upload && !job.upload.ended) jobs.set(name, job.upload)
      else jobs.delete(name)
    }
    free()
  }
  try { return await work(job) } finally {
    if (job.using.size) void Promise.allSettled([...job.using]).then(over)
    else over()
  }
}

/** p goes on changing the sandbox until it has ended, also when nobody waits for it any more. */
export function stillUsing<T>(job: Job, p: Promise<T>): Promise<T> {
  job.using.add(p)
  const ended = () => { job.using.delete(p) }
  p.then(ended, ended)
  return p
}

/** What is being done with a sandbox now. Held for a restore and none under way: that failed, also if its hold does not say so. */
export const jobOf = (name: string): Job['kind'] | null => jobs.get(name)?.kind ?? null

/** Whether any sandbox is being backed up or restored now */
export const anyJob = (): boolean => jobs.size > 0

/** Ends a job, and its upload, and waits until it has let go of the sandbox. */
export async function cancel(job: Job, why: string): Promise<void> {
  job.cancelled = true
  job.abort.abort(new BusyError(why))
  if (job.upload) await cancel(job.upload, why)
  await job.letGo
}

/** Before a sandbox is deleted: ends its backup or restore, without starting it again. Waits until that has let go of it. */
export async function cancelBackup(name: string): Promise<void> {
  const job = jobs.get(name)
  if (!job) return
  try { await within(cancel(job, `${name} is being deleted`), CANCEL_LIMIT_MS) } catch {
    throw new Error(`${name} was not deleted: its ${job.kind === 'restore' ? 'restore' : 'backup'} did not end. Try again later`)
  }
}

// ---- The state

/** Changes backup.json, for what must not get in the way if it cannot be written. */
function note(name: string, backupId: string, how: (s: BackupState) => BackupState): void {
  try { changeBackupState(name, backupId, how) } catch (err) { console.error(`[backup] ${name}: cannot note how it went:`, textOf(err)) }
}

const ended = (result: 'ok' | 'failed', message?: string): BackupState['last'] => ({ at: new Date().toISOString(), result, ...(message ? { message: message.slice(0, 1000) } : {}) })

/** Its backup.json; an error when it cannot be backed up now. */
function stateToBackUp(name: string): BackupState {
  const state = backupState(name)
  if (!state) throw new Error(`Backups were never turned on for ${name}`)
  if (state.foreign) throw new Error(FOREIGN_TEXT)
  const hold = holdOf(name)
  if (hold) throw new HeldError(name, hold)
  return state
}

/** What a restore needs to know of the sandbox: in its directory, so it is in the backup. The fields of clone-sandbox's. */
function writeManifest(name: string, box: Box, state: BackupState): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const compose = parseComposeText(fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')) as { services?: { sandbox?: { image?: string } } } | null
  const sleep = sleepSettingsOf(name)
  writeSandboxFileAtomic(dir, MANIFEST_FILE, JSON.stringify({
    format: 1, source: name, owner: box.owner, runtime: box.runtime, template: box.template, image: compose?.services?.sandbox?.image ?? null,
    limits: limitsOf(name), disk: ownDiskLimitOf(name), idle_timeout: sleep.idle_timeout ?? null, deep_sleep_after: sleep.deep_sleep_after ?? null,
    copied_at: new Date().toISOString(), secrets_excluded: true, volumes: box.volumes.map(v => v.slice(name.length + 1)),
    ...(titleIn(dir) ? { title: titleIn(dir) } : {}),
    backupId: state.backupId, schedule: state.schedule, p9m_version: p9mVersion(),
  }, null, 2), 0o600)
}

// ---- Backups

type Container = Awaited<ReturnType<RunDeps['state']>>
type Box = Pick<SandboxMeta, 'owner' | 'runtime' | 'template' | 'status'> & { volumes: string[]; container: Container }

const isRunning = (c: Container) => c !== null && !['exited', 'created', 'dead'].includes(c.status)
/** Started between the two looks at it. One made and never started is from the year 1. */
const wasStarted = (before: Container, after: Container) =>
  after?.startedAt !== undefined && after.startedAt !== before?.startedAt && Date.parse(after.startedAt) > 0

/** Everything that can be done before it is stopped. Whether it runs is looked at last. */
async function prepare(name: string, state: BackupState, d: RunDeps, signal: AbortSignal): Promise<Box> {
  await orAbort(d.restic.ready(), signal, 0)
  const volumes = await orAbort(d.volumes(name), signal, 0)
  if (!volumes.length) throw new Error(`${name} has no volumes`)
  const container = await orAbort(d.state(name), signal, 0)
  const sandbox = await orAbort(d.sandbox(name), signal, 0)
  if (!sandbox) throw new Error(`Sandbox not found: ${name}`)
  if (sandbox.status === 'creating') throw new Error(`${name} is being created`)
  const box = { ...sandbox, volumes, container }
  writeManifest(name, box, state)
  return box
}

function backUp(name: string, kind: 'ahead' | 'backup' | 'safety', box: Box, state: BackupState, d: RunDeps, signal: AbortSignal): Promise<{ id: string }> {
  // A comma would end the tag
  const tags = [`p9m:${kind}`, `name:${name}`, `owner:${box.owner.replaceAll(',', '%2C')}`]
  return d.restic.backup({ sandbox: name, backupId: state.backupId, volumes: box.volumes, tags, signal })
}

/** Uploads most of the data while the sandbox runs, so that the backup itself is short. */
export async function uploadAhead(name: string, deps: Partial<RunDeps> = {}): Promise<void> {
  await asJob(name, 'ahead', async job => {
    const d = withDefaults(deps)
    const limit = setTimeout(() => job.abort.abort(new Error(`Given up: the upload took longer than ${formatDuration(AHEAD_LIMIT_MS)}`)), AHEAD_LIMIT_MS)
    try { await upload(name, job, d) } finally { clearTimeout(limit) }
  })
}

/** The same, as a part of this job. */
export async function upload(name: string, job: Job, d: RunDeps): Promise<void> {
  const signal = job.abort.signal
  const state = stateToBackUp(name)
  const box = await prepare(name, state, d, signal)
  await orAbort(backUp(name, 'ahead', box, state, d, signal), signal, GRACE_MS)
  changeBackupState(name, state.backupId, s => ({ ...s, aheadAt: new Date().toISOString() }))
}

/**
 * Stops the sandbox, backs it up and starts it again, if it was running or someone visited it meanwhile. An upload ahead
 * under way gives way. safety: kept for seven days, whatever BACKUP_KEEP says; keepHeld: once it is made, the sandbox
 * stays stopped and held; slot: the one it is for; stopBefore: if it runs, it is not stopped after that (TooLateError).
 * Old backups stay: see upkeep.ts.
 */
export async function stoppedBackup(name: string, opts: { safety?: boolean; keepHeld?: boolean; slot?: Date; stopBefore?: Date }, deps: Partial<RunDeps> = {}): Promise<BackupEntry> {
  const other = jobs.get(name)
  if (other?.kind === 'ahead') await cancel(other, `${name} is being backed up: the upload ahead was ended`)
  return asJob(name, 'stopped', async job => backUpStopped(name, opts, job, withDefaults(deps)))
}

/** The same, as a part of this job. */
export async function backUpStopped(name: string, opts: { safety?: boolean; keepHeld?: boolean; slot?: Date; stopBefore?: Date }, job: Job, d: RunDeps): Promise<BackupEntry> {
  const signal = job.abort.signal
  const state = stateToBackUp(name), { backupId } = state
  // Put back when the backup is put off (QuietTimeoutError): that slot is not dealt with yet
  const handledBefore = state.handledSlot
  const dealtWith = opts.slot && { handledSlot: opts.slot.toISOString() }
  let box: Box, hold: Hold
  const slow = setTimeout(() => job.abort.abort(new Error(`The storage or Docker did not answer within ${formatDuration(PREPARE_LIMIT_MS)}`)), PREPARE_LIMIT_MS)
  try {
    box = await prepare(name, state, d, signal)
    if (box.status === 'running') await assertOwnHolder(name) // stopped, it would not start again
    signal.throwIfAborted()
    refuseIfRemoving(name)
    if (opts.stopBefore && Date.now() > opts.stopBefore.getTime() && (box.status === 'running' || isRunning(box.container))) {
      throw new TooLateError('It could not be stopped in time: the storage was slow to answer, or the sandbox was started meanwhile')
    }
    const held = holdOf(name)
    if (held) throw new HeldError(name, held)
    // A backup that Purgatorium does not survive is not made over and over. Not sooner: until here nothing was done
    if (dealtWith) changeBackupState(name, backupId, s => ({ ...s, ...dealtWith }))
    hold = holdSandbox(name, 'backup', box.status === 'running')
  } catch (err) {
    if (!isBusy(name, err) && !(err instanceof TooLateError)) {
      console.error(`[backup] ${name}: failed, it was not stopped:`, textOf(err))
      note(name, backupId, s => ({ ...s, ...dealtWith, last: ended('failed', textOf(err)) }))
    }
    throw err
  } finally { clearTimeout(slow) }

  // Held from here on: nothing below may keep it so. Only what is bounded is awaited
  const since = Date.now()
  const limit = setTimeout(() => job.abort.abort(new Error(`Given up: it took longer than ${formatDuration(d.config.maxStopMs)} (BACKUP_MAX_STOP)`)), Math.min(d.config.maxStopMs, MAX_TIMER_MS))
  const held: Held = { since: hold.since, ran: hold.wasRunning, unwanted: [] }
  let entry: BackupEntry | null = null
  let failure: unknown
  try {
    const id = await backUpHeld(name, opts.safety ? 'safety' : 'backup', box, state, held, d, signal, opts.stopBefore)
    const now = Date.now()
    const made: BackupEntry = { id, at: new Date(now).toISOString(), stoppedMs: null, ...(opts.safety ? { safetyUntil: new Date(now + SAFETY_MS).toISOString() } : {}) }
    // Before it is started: a Purgatorium that stops then would not know of it
    changeBackupState(name, backupId, s => ({ ...s, last: ended('ok'), backups: [made, ...s.backups], ranSinceBackup: opts.safety ? s.ranSinceBackup : undefined }))
    held.unwanted = held.unwanted.filter(x => x !== id)
    entry = made
  } catch (err) { failure = err } finally { clearTimeout(limit) }
  // Being deleted: not for a restore any more
  const gone = opts.keepHeld && (job.cancelled || isRemoving(name))
  if (entry && opts.keepHeld && !gone) {
    if (held.unwanted.length) note(name, backupId, s => addUnwanted(s, held.unwanted))
    return entry
  }

  // Put off or too late before its stop: it runs as it did, nothing to start again unless someone visited it
  const neverStopped = !entry && (failure instanceof QuietTimeoutError || failure instanceof TooLateError)
  const stuck = await bringBack(name, box.owner, neverStopped ? { ran: false } : held, job, d)
  const notStarted = stuck && `The sandbox did not start again: ${stuck}`
  if (notStarted) console.error(`[backup] ${name}: ${notStarted}`)
  if (entry) {
    const made: BackupEntry = entry = { ...entry, stoppedMs: held.ran && !stuck && !job.cancelled ? Date.now() - since : null }
    console.log(`[backup] ${name}: backed up${made.stoppedMs === null ? '' : `, stopped for ${Math.round(made.stoppedMs / 1000)} s`}`)
    note(name, backupId, s => ({ ...addUnwanted(s, held.unwanted), last: ended('ok', notStarted ?? undefined), backups: s.backups.map(b => b.id === made.id ? made : b) }))
  } else if (failure instanceof QuietTimeoutError) {
    // Put off, neither made nor failed: nothing was stopped
    console.warn(`[backup] ${failure.message}`)
    note(name, backupId, s => ({ ...addUnwanted(s, held.unwanted), ...(dealtWith ? { handledSlot: handledBefore } : {}) }))
  } else if (failure instanceof TooLateError) {
    // Nothing was stopped; the scheduler notes the slot as missed
    console.warn(`[backup] ${name}: ${failure.message}`)
    if (held.unwanted.length) note(name, backupId, s => addUnwanted(s, held.unwanted))
  } else {
    console.error(`[backup] ${name}: failed:`, textOf(failure))
    note(name, backupId, s => ({ ...addUnwanted(s, held.unwanted), last: ended('failed', [textOf(failure), notStarted].filter(Boolean).join('. ')) }))
  }
  if (!entry) throw failure
  if (gone) throw new Error(`${name} is being deleted`)
  return entry
}

interface Held {
  since: string
  /** It ran, when it was held or since */
  ran: boolean
  /** Made, but no backups: to be forgotten */
  unwanted: string[]
  /** A stop that was given up on: it may still stop the sandbox */
  lateStop?: Promise<void>
}

/** Stops the held sandbox and backs it up; once more if it was started meanwhile (Sablier does, for a visit that comes
 * before Traefik has dropped its router). The backup's id. */
async function backUpHeld(name: string, kind: 'backup' | 'safety', box: Box, state: BackupState, held: Held, d: RunDeps, signal: AbortSignal, stopBefore?: Date): Promise<string> {
  let last = box.container
  const look = async (state = orAbort(d.state(name), signal, GRACE_MS)) => {
    const now = await state
    const started = wasStarted(last, now)
    last = now
    if (started) {
      held.ran = true
      ranSinceHeld(name)
    }
    return now
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal.throwIfAborted()
    // Also one that is asleep: the stop waits for a start under way
    const stop = d.stop(name, held.since, stopBefore)
    try { await orAbort(stop, signal, GRACE_MS) } catch (err) {
      if (err === signal.reason) held.lateStop = stop
      await look(within(d.state(name), GRACE_MS)).catch(() => {}) // that start may have come through
      throw err
    }
    const before = await look()
    if (isRunning(before)) continue
    signal.throwIfAborted()
    const backup = backUp(name, kind, box, state, d, signal)
    let id: string
    try { ({ id } = await orAbort(backup, signal, GRACE_MS)) } catch (err) {
      // Left to itself it may still end well, of a sandbox that runs by then
      backup.then(late => note(name, state.backupId, s => addUnwanted(s, [late.id])), () => {})
      throw err
    }
    held.unwanted.push(id)
    const after = await look()
    if (!isRunning(after) && after?.startedAt === before?.startedAt) return id
  }
  throw new Error('The sandbox was started during the backup, twice')
}

/** Lets a sandbox go and starts it again if it ran, or someone visited it. Why it did not start, or null. */
export async function bringBack(name: string, owner: string, { ran, lateStop }: Pick<Held, 'ran' | 'lateStop'>, job: Job, d: Pick<RunDeps, 'resume'>): Promise<string | null> {
  let start = ran
  const stuck = await tries(async () => {
    start ||= holdOf(name)?.wakeAfter ?? false
    start &&= !job.cancelled && !isRemoving(name)
    releaseHold(name, start)
  })
  return stuck !== null || !start ? stuck : startReleased(name, owner, ran, resumingOf(name)?.since, d.resume, lateStop)
}

/**
 * Starts a sandbox that was let go, unless it is stopped, put into deep sleep or deleted on purpose by then. Why it did
 * not start, or null. since: of the hold that its hold.json says was released; undefined when that could not be written.
 * lateStop: a stop that may still take it down; once that has ended, it is started once more.
 */
async function startReleased(name: string, owner: string, kept: boolean, since: string | undefined, resume: RunDeps['resume'], lateStop?: Promise<void>): Promise<string | null> {
  const start = () => tries(async () => {
    if (isRemoving(name) || (since !== undefined && resumingOf(name)?.since !== since)) return
    await startAgain(name, owner, kept, resume)
  })
  const stuck = await start()
  if (since === undefined) return stuck
  if (!lateStop) resumeDone(name, since)
  else void lateStop.catch(() => {}).then(start).then(late => {
    if (late) console.error(`[backup] ${name} did not start again after a late stop: ${late}`)
    resumeDone(name, since)
  })
  return stuck
}

/** Why it failed each time, or null. */
export async function tries(what: () => Promise<void>): Promise<string | null> {
  for (let n = 1; ; n++) {
    try { await what(); return null } catch (err) {
      if (n === RESUME_TRIES) return textOf(err)
      await pause(RESUME_PAUSE_MS)
    }
  }
}

/** kept: its place was kept while it was held, and is until it runs. */
async function startAgain(name: string, owner: string, kept: boolean, resume: RunDeps['resume']): Promise<void> {
  const release = kept ? keepPlace(owner, name) : () => {}
  try { await within(resume(name, kept), RESUME_LIMIT_MS) } catch (err) {
    if (err instanceof HeldError) wakeAfterHold(name) // held again meanwhile: started after that
    // A visitor is told so: at the limit, or locked
    else if (!['LIMIT', 'LOCKED'].includes(String((err as { code?: unknown }).code))) throw err
  } finally { release() }
}

// ---- Purgatorium's start

const heldSandboxes = () => listSandboxDirs().filter(e => holdIn(e.dir) || resumingIn(e.dir)).map(e => e.name)

/**
 * The holds an earlier Purgatorium left: a backup's is dropped, a restore's stays, as failed (its data may be half
 * loaded). The sandboxes to start again, with those it had let go and not started yet.
 */
export async function recoverHolds(names: string[] = heldSandboxes()): Promise<string[]> {
  const start: string[] = []
  for (const name of names) {
    try {
      if (resumingOf(name)) start.push(name)
      const hold = holdOf(name)
      if (!hold) continue
      if (hold.reason === 'restore') {
        if (!hold.failed) failHold(name, 'Purgatorium was stopped meanwhile')
        continue
      }
      const again = hold.wasRunning || hold.wakeAfter
      releaseHold(name, again)
      console.log(`[backup] ${name}: Purgatorium was stopped during its backup`)
      if (again) start.push(name)
      const state = backupState(name)
      // It may have been made by then
      if (state && !(state.last && state.last.at > hold.since)) note(name, state.backupId, s => ({ ...s, last: ended('failed', 'Purgatorium was stopped during the backup') }))
    } catch (err) { console.error(`[backup] ${name}: what its backup left:`, textOf(err)) }
  }
  return start
}

// Removing the leftover containers needs no storage
const NO_STORAGE: BackupConfig = { repository: '', password: '', minIntervalMs: 0, keep: 1, keepDeletedMs: 0, maxStopMs: 0, env: {} }

/**
 * At Purgatorium's start, around its migrations: they leave a held sandbox alone, so the holds go first, and what is
 * started again starts migrated. Also when backups were turned off since. Without anything left it only migrates.
 */
export async function recoverBackups(
  migrate: () => Promise<unknown>,
  deps: { config?: BackupConfig | null; restic?: Pick<Restic, 'cleanUp'>; resume?: RunDeps['resume']; settle?: (name: string) => Promise<void> } = {},
): Promise<void> {
  const config = deps.config === undefined ? backupConfig() : deps.config
  const left = heldSandboxes()
  if (!config && !left.length) { await migrate(); return }
  // A container that cannot be removed (restic on a dead NFS) keeps no sandbox down: a backup only reads its data
  try { await within(cleanUp(deps.restic ?? restic(config ?? NO_STORAGE)), CLEANUP_LIMIT_MS) } catch (err) { cleanUpFailed(err) }
  const forBackup = new Set(left.filter(name => { try { return holdOf(name)?.reason === 'backup' } catch { return false } }))
  const start = (await recoverHolds(left)).map(name => ({ name, since: resumingOf(name)?.since }))
  // Docker goes on with a stop the killed Purgatorium asked for (its backup's): a start meanwhile finds the sandbox's
  // container still running and starts only the rest, and the container then stops, for good. Stopped first, to the end
  const settle = deps.settle ?? settleStop
  await Promise.all(start.filter(s => forBackup.has(s.name)).map(async ({ name }) => {
    try { await within(settle(name), CLEANUP_LIMIT_MS) } catch (err) { console.warn(`[backup] ${name}: stopping it before its start again: ${textOf(err)}`) }
  }))
  await migrate()
  await Promise.all(start.map(async ({ name, since }) => {
    const stuck = await startReleased(name, ownerOf(name), true, since, deps.resume ?? resumeHeld)
    if (!stuck) return
    console.error(`[backup] ${name} did not start again: ${stuck}`)
    const state = (() => { try { return backupState(name) } catch { return null } })()
    if (state) note(name, state.backupId, s => ({ ...s, last: ended(s.last?.result === 'ok' ? 'ok' : 'failed', [s.last?.message, `The sandbox did not start again: ${stuck}`].filter(Boolean).join('. ')) }))
  }))
}

/** Ends a stop that may still be under way: compose's stop waits for it (or stops what still runs). */
async function settleStop(name: string): Promise<void> {
  const dir = sandboxDir(name)
  if (dir) await composeStop(`${dir}/docker-compose.yml`)
}

const cleanUpFailed = (err: unknown) => console.warn(`[backup] cleaning up after an earlier Purgatorium: ${textOf(err)}`)

/** Removes the leftover containers; what cannot be removed now is tried again every minute. */
async function cleanUp(r: Pick<Restic, 'cleanUp'>): Promise<void> {
  try { await r.cleanUp() } catch (err) {
    cleanUpFailed(err)
    setTimeout(() => { void cleanUp(r) }, CLEANUP_RETRY_MS)
  }
}

function ownerOf(name: string): string {
  try { return identityOf(fs.readFileSync(`${sandboxDir(name)}/docker-compose.yml`, 'utf8')).owner } catch { return 'admin' }
}
