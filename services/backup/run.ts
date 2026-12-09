import fs from 'fs'
import { getSandboxState, type SandboxMeta, type SandboxState } from '../docker'
import { formatDuration } from '../duration'
import { failHold, HeldError, holdIn, holdOf, holdSandbox, ranSinceHeld, releaseHold, resumeDone, resumingIn, resumingOf, wakeAfterHold, type Hold } from '../hold'
import { parseComposeText } from '../composeCache'
import { listProjectVolumes } from '../project'
import { keepPlace } from '../quota'
import { isRemoving, refuseIfRemoving } from '../removing'
import { limitsOf } from '../resourceSettings'
import { sandboxService } from '../sandbox'
import { writeSandboxFileAtomic } from '../sandboxFs'
import { listSandboxDirs, ownerOfCompose, sandboxDir } from '../sandboxPaths'
import { sleepSettingsOf } from '../sleepSettings'
import { backupConfig, type BackupConfig } from './config'
import { restic, type Restic, type Snapshot } from './restic'
import { backupState, MANIFEST_FILE, updateBackupState, type BackupEntry, type BackupState } from './state'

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
  /** For the hold of that time (Hold.since) */
  stop: (name: string, heldSince: string) => Promise<void>
  /** kept: past the limits, since its place was kept; otherwise within them */
  resume: (name: string, kept: boolean) => Promise<void>
}

const SAFETY_MS = 7 * 24 * 3_600_000
// How long what was aborted may take to end before it is left to itself (restic's container gets 20 s to stop)
const GRACE_MS = 60_000
const RESUME_TRIES = 3
const RESUME_PAUSE_MS = 5000
const RESUME_LIMIT_MS = 5 * 60_000
const CLEANUP_LIMIT_MS = 60_000
const CLEANUP_RETRY_MS = 60_000
// setTimeout fires at once for a longer time
const MAX_TIMER_MS = 2 ** 31 - 1

const resumeSandbox: RunDeps['resume'] = (name, kept) => kept ? sandboxService.resumeSandbox(name) : sandboxService.startSandbox(name)

function withDefaults(deps: Partial<RunDeps>): RunDeps {
  const config = deps.config ?? backupConfig()
  if (!config) throw new Error('Backups are off on this server')
  return {
    config,
    restic: deps.restic ?? restic(config),
    sandbox: deps.sandbox ?? (async name => (await sandboxService.listSandboxStates()).find(s => s.name === name)),
    state: deps.state ?? getSandboxState,
    volumes: deps.volumes ?? listProjectVolumes,
    stop: deps.stop ?? ((name, heldSince) => sandboxService.stopSandbox(name, heldSince)),
    resume: deps.resume ?? resumeSandbox,
  }
}

const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** What p gives. Once aborted, p may still end for graceMs; then it is left to itself, and the abort's reason thrown. */
function orAbort<T>(p: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const aborted = () => { timer = setTimeout(() => reject(signal.reason), graceMs) }
    if (signal.aborted) aborted()
    else signal.addEventListener('abort', aborted, { once: true })
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
    })
  })
}

/** What p gives within that time; then it is left to itself. */
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(new Error(`it took longer than ${formatDuration(ms)}`)), ms)
  try { return await orAbort(p, limit.signal, 0) } finally { clearTimeout(timer) }
}

// ---- One at a time per sandbox

interface Job {
  kind: 'ahead' | 'stopped'
  abort: AbortController
  /** Not to be started again: it is being deleted */
  cancelled: boolean
  /** When it no longer uses the sandbox. The job may go on after that (forgetting old backups) */
  letGo: Promise<void>
  free: () => void
}

const jobs = new Map<string, Job>()

async function asJob<T>(name: string, kind: Job['kind'], work: (job: Job) => Promise<T>): Promise<T> {
  refuseIfRemoving(name)
  if (jobs.has(name)) throw new Error(`${name} is being backed up already`)
  let free!: () => void
  const letGo = new Promise<void>(r => { free = r })
  const job: Job = { kind, abort: new AbortController(), cancelled: false, letGo, free }
  jobs.set(name, job)
  try { return await work(job) } finally {
    jobs.delete(name)
    free()
  }
}

async function cancel(job: Job, why: string): Promise<void> {
  job.cancelled = true
  job.abort.abort(new Error(why))
  await job.letGo
}

/** Before a sandbox is deleted: ends its backup, without starting it again. Waits until that has let go of it. */
export async function cancelBackup(name: string): Promise<void> {
  const job = jobs.get(name)
  if (job) await cancel(job, `${name} is being deleted`)
}

// ---- The state

/** Changes backup.json, if it is still this sandbox's: another may have taken its name. */
function change(name: string, backupId: string, how: (s: BackupState) => BackupState): BackupState {
  return updateBackupState(name, s => {
    if (s.backupId !== backupId) throw new Error(`${name} is another sandbox now`)
    return how(s)
  })
}

/** The same, for what must not get in the way if it cannot be written. */
function note(name: string, backupId: string, how: (s: BackupState) => BackupState): void {
  try { change(name, backupId, how) } catch (err) { console.error(`[backup] ${name}: cannot note how it went:`, textOf(err)) }
}

const remember = (s: BackupState, unwanted: string[]): BackupState => unwanted.length ? { ...s, unwanted: [...new Set([...s.unwanted ?? [], ...unwanted])] } : s
function forgotten(s: BackupState, ids: string[]): BackupState {
  const { unwanted = [], ...rest } = s
  const left = unwanted.filter(id => !ids.includes(id))
  return left.length ? { ...rest, unwanted: left } : rest
}

const ended = (result: 'ok' | 'failed', message?: string): BackupState['last'] => ({ at: new Date().toISOString(), result, ...(message ? { message: message.slice(0, 1000) } : {}) })

/** Its backup.json; an error when it cannot be backed up now. */
function stateToBackUp(name: string): BackupState {
  const state = backupState(name)
  if (!state) throw new Error(`Backups were never turned on for ${name}`)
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
    limits: limitsOf(name), idle_timeout: sleep.idle_timeout ?? null, deep_sleep_after: sleep.deep_sleep_after ?? null,
    copied_at: new Date().toISOString(), secrets_excluded: true, volumes: box.volumes.map(v => v.slice(name.length + 1)),
    backupId: state.backupId, schedule: state.schedule,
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
    const d = withDefaults(deps), signal = job.abort.signal
    const state = stateToBackUp(name)
    const box = await prepare(name, state, d, signal)
    await orAbort(backUp(name, 'ahead', box, state, d, signal), signal, GRACE_MS)
    change(name, state.backupId, s => ({ ...s, aheadAt: new Date().toISOString() }))
  })
}

/**
 * Stops the sandbox, backs it up and starts it again, if it was running or someone visited it meanwhile. An upload ahead
 * under way gives way. safety: kept for seven days, whatever BACKUP_KEEP says; keepHeld: once it is made, the sandbox
 * stays stopped and held.
 */
export async function stoppedBackup(name: string, opts: { safety?: boolean; keepHeld?: boolean }, deps: Partial<RunDeps> = {}): Promise<BackupEntry> {
  const other = jobs.get(name)
  if (other?.kind === 'ahead') await cancel(other, `${name} is being backed up: the upload ahead was ended`)
  return asJob(name, 'stopped', async job => {
    const d = withDefaults(deps), signal = job.abort.signal
    const state = stateToBackUp(name), { backupId } = state
    let box: Box, hold: Hold
    try {
      box = await prepare(name, state, d, signal)
      signal.throwIfAborted()
      refuseIfRemoving(name)
      hold = holdSandbox(name, 'backup', box.status === 'running')
    } catch (err) {
      console.error(`[backup] ${name}: failed, it was not stopped:`, textOf(err))
      note(name, backupId, s => ({ ...s, last: ended('failed', textOf(err)) }))
      throw err
    }

    // Held from here on: nothing below may keep it so. Only what is bounded is awaited
    const since = Date.now()
    const limit = setTimeout(() => job.abort.abort(new Error(`Given up: it took longer than ${formatDuration(d.config.maxStopMs)} (BACKUP_MAX_STOP)`)), Math.min(d.config.maxStopMs, MAX_TIMER_MS))
    const held: Held = { since: hold.since, ran: hold.wasRunning, unwanted: [] }
    let entry: BackupEntry | null = null
    let failure: unknown
    try {
      const id = await backUpHeld(name, opts.safety ? 'safety' : 'backup', box, state, held, d, signal)
      const now = Date.now()
      const made: BackupEntry = { id, at: new Date(now).toISOString(), stoppedMs: null, ...(opts.safety ? { safetyUntil: new Date(now + SAFETY_MS).toISOString() } : {}) }
      // Before it is started: a Purgatorium that stops then would not know of it
      change(name, backupId, s => ({ ...s, last: ended('ok'), backups: [made, ...s.backups] }))
      held.unwanted = held.unwanted.filter(x => x !== id)
      entry = made
    } catch (err) { failure = err } finally { clearTimeout(limit) }
    // Being deleted: not for a restore any more
    const gone = opts.keepHeld && (job.cancelled || isRemoving(name))
    if (entry && opts.keepHeld && !gone) {
      if (held.unwanted.length) note(name, backupId, s => remember(s, held.unwanted))
      return entry
    }

    const stuck = await bringBack(name, box.owner, held, job, d)
    const notStarted = stuck && `The sandbox did not start again: ${stuck}`
    if (notStarted) console.error(`[backup] ${name}: ${notStarted}`)
    if (entry) {
      const made: BackupEntry = entry = { ...entry, stoppedMs: held.ran && !stuck && !job.cancelled ? Date.now() - since : null }
      console.log(`[backup] ${name}: backed up${made.stoppedMs === null ? '' : `, stopped for ${Math.round(made.stoppedMs / 1000)} s`}`)
      note(name, backupId, s => ({ ...remember(s, held.unwanted), last: ended('ok', notStarted ?? undefined), backups: s.backups.map(b => b.id === made.id ? made : b) }))
    } else {
      console.error(`[backup] ${name}: failed:`, textOf(failure))
      note(name, backupId, s => ({ ...remember(s, held.unwanted), last: ended('failed', [textOf(failure), notStarted].filter(Boolean).join('. ')) }))
    }
    job.free()
    await tidy(name, backupId, entry !== null, held.unwanted, d)
    if (!entry) throw failure
    if (gone) throw new Error(`${name} is being deleted`)
    return entry
  })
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
async function backUpHeld(name: string, kind: 'backup' | 'safety', box: Box, state: BackupState, held: Held, d: RunDeps, signal: AbortSignal): Promise<string> {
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
    const stop = d.stop(name, held.since)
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
      backup.then(async late => {
        note(name, state.backupId, s => remember(s, [late.id]))
        await d.restic.forget([late.id])
        note(name, state.backupId, s => forgotten(s, [late.id]))
      }).catch(() => {})
      throw err
    }
    held.unwanted.push(id)
    const after = await look()
    if (!isRunning(after) && after?.startedAt === before?.startedAt) return id
  }
  throw new Error('The sandbox was started during the backup, twice')
}

/** Lets a sandbox go and starts it again if it ran, or someone visited it. Why it did not start, or null. */
async function bringBack(name: string, owner: string, { ran, lateStop }: Held, job: Job, d: RunDeps): Promise<string | null> {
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
async function tries(what: () => Promise<void>): Promise<string | null> {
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
    else if ((err as { code?: unknown }).code !== 'LIMIT') throw err // a visitor is told so
  } finally { release() }
}

/**
 * Forgets what is no longer kept. Never a backup only because backup.json does not list it: after a lost server or a
 * disk rolled back, the repository knows better. What cannot be done now is done after the next backup.
 */
async function tidy(name: string, backupId: string, made: boolean, unwanted: string[], d: RunDeps): Promise<void> {
  try {
    if (!made && !unwanted.length && !backupState(name)?.unwanted?.length) return
    const snapshots = (await d.restic.snapshots({ backupId })).filter(s => s.host === backupId)
    // The list first: it must not show a backup that is gone
    const state = made ? change(name, backupId, s => reallyKept(remember(s, unwanted), snapshots, d.config.keep)) : backupState(name)
    const none = [...unwanted, ...(state?.backupId === backupId ? state.unwanted ?? [] : [])]
    const gone = snapshots.filter(s => none.includes(s.id) || (made && s.tags.includes('p9m:ahead')))
    // Before keepLast, which would count them
    if (gone.length) await d.restic.forget(gone.map(s => s.id))
    if (none.length) change(name, backupId, s => forgotten(s, none))
    if (made) await d.restic.keepLast(backupId, d.config.keep)
  } catch (err) {
    console.warn(`[backup] ${name}: old backups are not forgotten now, but after the next backup: ${textOf(err)}`)
  }
}

/**
 * The list without those that go: it keeps what keepLast will keep (the newest `keep` in the repository, whether listed
 * or not), and the safety ones until their day. Those past it are unwanted from then on.
 */
function reallyKept(s: BackupState, snapshots: Snapshot[], keep: number): BackupState {
  const tagged = (tag: string) => snapshots.filter(x => x.tags.includes(tag) && !s.unwanted?.includes(x.id))
  const newest = tagged('p9m:backup').sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, keep)
  const stay = new Set([...newest, ...tagged('p9m:safety')].map(x => x.id))
  const past = s.backups.filter(b => b.safetyUntil && Date.parse(b.safetyUntil) <= Date.now())
  return remember({ ...s, backups: s.backups.filter(b => stay.has(b.id) && !past.includes(b)) }, past.map(b => b.id))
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
  deps: { config?: BackupConfig | null; restic?: Pick<Restic, 'cleanUp'>; resume?: RunDeps['resume'] } = {},
): Promise<void> {
  const config = deps.config === undefined ? backupConfig() : deps.config
  const left = heldSandboxes()
  if (!config && !left.length) { await migrate(); return }
  // A container that cannot be removed (restic on a dead NFS) keeps no sandbox down: a backup only reads its data
  try { await within(cleanUp(deps.restic ?? restic(config ?? NO_STORAGE)), CLEANUP_LIMIT_MS) } catch (err) { cleanUpFailed(err) }
  const start = (await recoverHolds(left)).map(name => ({ name, since: resumingOf(name)?.since }))
  await migrate()
  await Promise.all(start.map(async ({ name, since }) => {
    const stuck = await startReleased(name, ownerOf(name), true, since, deps.resume ?? resumeSandbox)
    if (!stuck) return
    console.error(`[backup] ${name} did not start again: ${stuck}`)
    const state = (() => { try { return backupState(name) } catch { return null } })()
    if (state) note(name, state.backupId, s => ({ ...s, last: ended(s.last?.result === 'ok' ? 'ok' : 'failed', [s.last?.message, `The sandbox did not start again: ${stuck}`].filter(Boolean).join('. ')) }))
  }))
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
  try { return ownerOfCompose(fs.readFileSync(`${sandboxDir(name)}/docker-compose.yml`, 'utf8')) } catch { return 'admin' }
}
