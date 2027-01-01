import { titleFrom } from '../title'
import { writeTitleTo } from '../titleWrite'
import { isCreating } from '../executor/busy'
import { isAdminOwner } from '../allowlist'
import { parseComposeText } from '../composeCache'
import { assertMadeAgain } from '../executor/notMadeAgain'
import { takeDownNow } from '../executor/takeDown'
import { measurementDone, volumesReplaced } from '../diskSampler'
import { hostResources } from '../docker'
import { formatDuration } from '../duration'
import { HeldError, holdOf } from '../hold'
import { readMounts, type HostMount } from '../hostMounts'
import { changeHold, failHold, holdSandbox, releaseHold } from '../holdWrite'
import { foxgloveVersion, older } from '../imageMigration'
import { imageKind } from '../networkMigration'
import { portsOfText, writePorts } from '../declaredPorts'
import { appsDomain } from '../domains'
import { isRemoving, refuseIfRemoving } from '../removing'
import { formatBytes, parseDiskLimit, resourceDefaults, type Limits } from '../resources'
import { listRuntimes, oldRuntime } from '../runtimeLoader'
import { readSandboxFile, readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { EXTRAS_FILE, extrasForNew, extrasOf, noExtrasNote } from '../extras'
import { rawNameOf } from '../naming'
import { WEB_READS } from '../webUser'
import { newSandboxDir, sandboxDir } from '../sandboxPaths'
import { incarnationOf } from '../executor/runs'
import { sandboxOps } from '../executor/sandboxOps'
import { failJob, finishJob, ownJob, PREPARED_FOR_MS, refused, type JobPhase, type RestoreJob } from './restoreJobs'
import { cappedSleepDefault, normalizeDeepSleepAfter, normalizeIdleTimeout } from '../sleepSettings'
import { retiredNote, templateForData } from '../retiredTemplates'
import { gatewayOf } from '../egress/gateways'
import { EGRESS_FILE, forCopy, parseState, type EgressState } from '../egress/state'
import { rangesStore } from '../egress/ranges'
import { applyMode, writeState } from '../executor/egressFiles'
import { findBackup, sourceOf, type FoundBackup } from './access'
import { GRACE_MS, orAbort, within } from './limit'
import { asJob, backUpStopped, bringBack, cancel, stillUsing, textOf, tries, upload, withDefaults, type Job, type RunDeps } from './run'
import { backupState, MANIFEST_FILE, type RestoreResult } from './state'
import { changeDeleted } from './stateWrite'
import { changeBackupState } from './stateWrite'
import { BASE_FILE, pinOf, repinBase, toNamedSystemVolumes } from '../executor/systemBase'
import { oldOverlays } from '../subpathForm'

/**
 * Restoring a backup, in place or as a new sandbox. Nothing is emptied before what it held is saved, and the backup was
 * looked at; from the first volume that is emptied until the last one is loaded the sandbox stays held, whatever happens.
 * Who may: claimRestore (access.ts), before.
 */

/** What a restore works with; tests replace it. */
export interface RestoreDeps extends RunDeps {
  /** Removes its containers, as deep sleep does */
  down: (name: string) => Promise<void>
  /** Removes a sandbox without an archive */
  discard: (name: string) => Promise<void>
  host: () => Promise<Limits>
}

/** A restore has one of the scheduler's places: it ends */
const LIMIT_MS = 12 * 3_600_000
const DISCARD_LIMIT_MS = 10 * 60_000

function depsOf(deps: Partial<RestoreDeps>): RestoreDeps {
  return {
    ...withDefaults(deps),
    down: deps.down ?? takeDownNow,
    discard: deps.discard ?? (name => sandboxOps.discardSandbox(name)),
    host: deps.host ?? hostResources,
  }
}

const NO_SUCH = 'There is no such backup'

/** Not AbortSignal.timeout: it can be garbage collected, and then never fires (Node 22). */
async function limited<T>(job: Job, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => job.abort.abort(new Error(`Given up: it took longer than ${formatDuration(LIMIT_MS)}`)), LIMIT_MS)
  try { return await work() } finally { clearTimeout(timer) }
}

/** How a restore went, for the page. */
function resultOf({ message, ...how }: Omit<RestoreResult, 'at'>): RestoreResult {
  return { at: new Date().toISOString(), ...how, ...(message ? { message: message.slice(0, 1000) } : {}) }
}

/** Notes that, which must not get in the way if it cannot be written. */
function noting(name: string, write: () => void): void {
  try { write() } catch (err) { console.error(`[backup] ${name}: cannot note how its restore went:`, textOf(err)) }
}

// ---- The backup

/** Written by Purgatorium (writeManifest in run.ts), but it comes from the storage: every field is checked. */
export interface Manifest {
  owner: string
  backupId: string
  runtime: string
  template: string
  image: string
  /** Null: none that can be used, so the default */
  limits: Limits | null
  /** The disk limit the admin gave the sandbox, in bytes; null: it had the server's */
  disk: number | null
  idleTimeout: string | null
  deepSleepAfter: string | null
  /** '' for none */
  title: string
}

/** Bytes as POST /sandboxes takes a disk limit */
export const diskText = (bytes: number): string => `${Math.ceil(bytes / 1024 ** 2)}m`

const isAbove0 = (v: unknown): v is number => typeof v === 'number' && isFinite(v) && v > 0

export function readManifest(text: string | null): Manifest {
  let m: Record<string, unknown> | null = null
  try { m = JSON.parse(text ?? 'null') as Record<string, unknown> | null } catch { /* damaged */ }
  const str = (key: string) => {
    const v = m?.[key]
    if (typeof v !== 'string' || v.length > 500) throw new Error('This backup cannot be restored: its manifest is missing or damaged')
    return v
  }
  const { cpus, memory } = (m?.limits ?? {}) as Record<string, unknown>
  const manifest = {
    owner: str('owner'), backupId: str('backupId'), runtime: str('runtime'), template: str('template'), image: str('image'),
    limits: isAbove0(cpus) && isAbove0(memory) ? { cpus, memory } : null,
    disk: isAbove0(m?.disk) ? parseDiskLimit(diskText(m.disk)) : null,
    idleTimeout: normalizeIdleTimeout(m?.idle_timeout), deepSleepAfter: normalizeDeepSleepAfter(m?.deep_sleep_after),
    title: titleFrom(m?.title),
  }
  if (m?.format !== 1) throw new Error("This backup's manifest is of a format that this Purgatorium does not know")
  return manifest
}

/** A backup in the storage. volumes: by their suffix */
interface Backup { manifest: Manifest; volumes: string[] }

/** Manifests made in deep sleep before 0.26.0 have the owner as the compose file has it: each $ as $$. Never the other way round */
const isOwner = (written: string, owner: string) => written === owner || written.replaceAll('$$', '$') === owner

/** Everything about the backup that can be wrong, before anything is done. */
async function look({ backupId, owner, entry }: FoundBackup, d: RestoreDeps, signal: AbortSignal): Promise<Backup> {
  await orAbort(d.restic.ready(), signal, 0)
  const snapshots = await orAbort(d.restic.snapshots({ backupId, signal }), signal, 0)
  const there = snapshots.some(s => s.id === entry.id && s.host === backupId && (s.tags.includes('p9m:backup') || s.tags.includes('p9m:safety')))
  if (!there) throw new Error('This backup is no longer in the storage')
  const manifest = readManifest(await orAbort(d.restic.readConfig(entry.id, MANIFEST_FILE, signal), signal, 0))
  if (manifest.backupId !== backupId || !isOwner(manifest.owner, owner)) throw new Error('This backup is of another sandbox')
  return { manifest, volumes: await orAbort(d.restic.volumesIn(entry.id, signal), signal, 0) }
}

/**
 * Why a sandbox with the image `serverImage` cannot be given the data of one with `manifestImage`; null when it can. A
 * newer image of the same kind can, as Purgatorium moves sandboxes to newer ones with their data.
 */
export function imageRefusal(manifestImage: string, serverImage: string | null): string | null {
  if (manifestImage === serverImage) return null
  // The whole suffix: -sysbox-vm is not -vm
  const then = foxgloveVersion(manifestImage), now = foxgloveVersion(serverImage)
  if (!then || !now || imageKind(manifestImage) !== imageKind(serverImage)) {
    return `This backup is of the sandbox image ${manifestImage}, whose data cannot be used with ${serverImage ?? 'any image here'}`
  }
  if (older(then, now) <= 0) return null
  return `This backup needs the sandbox image ${then.join('.')} or newer, and here it is ${now.join('.')}: Purgatorium has to be updated first`
}

export function imageIn(compose: unknown): string | null {
  const image = (compose as { services?: { sandbox?: { image?: unknown } } } | null)?.services?.sandbox?.image
  return typeof image === 'string' ? image : null
}

export interface Volume { volume: string; suffix: string }

/** The sandbox's volumes that are in the backup; its others are left as they are. lacks: those only the backup has */
export function volumesToLoad(name: string, volumes: string[], backup: Pick<Backup, 'volumes'>): { load: Volume[]; lacks: string[] } {
  const has = (suffix: string) => volumes.includes(`${name}_${suffix}`)
  const lacks = backup.volumes.filter(suffix => !has(suffix))
  if (lacks.length === backup.volumes.length) throw new Error(`This backup has none of the volumes of ${name}${lacks.length ? `, only ${lacks.join(', ')}` : ''}`)
  return { load: backup.volumes.filter(has).map(suffix => ({ volume: `${name}_${suffix}`, suffix })), lacks }
}

/** A sysbox-vm sandbox's system folders: overlays (system_etc, …) or, made before them, whole volumes (sandbox_etc, …) */
const OVERLAY_SUFFIX = /^system_[a-z]{1,16}$/
const NAMED_SYSTEM_SUFFIX = /^sandbox_(etc|usr|var|opt)$/

/**
 * A new sandbox made for a backup (as a new sandbox, or on another server), held: its system folders made as the
 * backup has them, before the backup's volumes are matched with its own. Overlays: on the base the backup's sandbox
 * was on (made again from its image if it is not here); whole volumes (a backup from before the overlays): named
 * volumes, as such a sandbox had. Nothing for a sandbox without system folders of its own.
 */
export async function matchSystemFolders(name: string, snapshot: string, backupVolumes: string[], d: Pick<RestoreDeps, 'down' | 'restic' | 'volumes'>, signal: AbortSignal): Promise<void> {
  // From its pin, not from its volumes: a repin that failed half way has removed them, and a retry must still make them
  const own = (await d.volumes(name)).map(v => v.slice(name.length + 1))
  const dir = sandboxDir(name)
  if (!own.some(s => OVERLAY_SUFFIX.test(s)) && !(dir && pinOf(readSandboxFileIfAny(dir, BASE_FILE)))) return
  if (backupVolumes.some(s => OVERLAY_SUFFIX.test(s))) {
    const pin = pinOf(await orAbort(d.restic.readConfig(snapshot, BASE_FILE, signal), signal, 0))
    if (!pin) throw new Error(`This backup does not say which base its system folders are on (${BASE_FILE})`)
    await orAbort(d.down(name), signal, 0)
    if (await repinBase(name, pin)) console.log(`[backup] ${name}: on the base of its backup, ${pin.ref}`)
  } else if (backupVolumes.some(s => NAMED_SYSTEM_SUFFIX.test(s))) {
    await orAbort(d.down(name), signal, 0)
    const dirs = await toNamedSystemVolumes(name)
    console.log(`[backup] ${name}: its system folders (${dirs.join(', ')}) are whole volumes, as in its backup`)
  }
}

/** Into a held sandbox, whose containers are removed: nothing can start it. emptying: from now on its data is not whole. another: the backup is of another sandbox (Restic.restoreVolume). */
export async function load(name: string, snapshot: string, volumes: Volume[], job: Job, d: Pick<RestoreDeps, 'down' | 'restic'>, { emptying = () => {}, another = false }: { emptying?: () => void; another?: boolean } = {}): Promise<void> {
  const signal = job.abort.signal
  await orAbort(measurementDone(name), signal, 0) // its container has a volume open
  await orAbort(stillUsing(job, d.down(name)), signal, GRACE_MS)
  for (const { volume, suffix } of volumes) {
    signal.throwIfAborted()
    refuseIfRemoving(name)
    emptying()
    await orAbort(stillUsing(job, d.restic.restoreVolume({ snapshot, suffix, volume, ...(another ? { another } : {}), signal })), signal, GRACE_MS)
  }
}

/** It stays held. If that cannot be noted (a full disk) it does so all the same. */
function fail(name: string, err: unknown): void {
  try { failHold(name, textOf(err).slice(0, 1000)) } catch (e) { console.error(`[backup] ${name}: cannot note that its restore failed:`, textOf(e)) }
}

// ---- In place

/**
 * Puts a sandbox back to one of its backups, and starts it again if it was running. One whose restore failed is held with
 * its data half loaded: it is loaded again, from this backup.
 */
export async function restoreInPlace(name: string, backupId: string, entryId: string, deps: Partial<RestoreDeps> = {}): Promise<void> {
  let backupAt: string | undefined
  const note = (result: RestoreResult['result'], message: string) => noting(name, () => {
    if (backupState(name)?.backupId !== backupId) return
    changeBackupState(name, backupId, s => ({ ...s, lastRestore: resultOf({ ...(backupAt ? { backupAt } : {}), result, message }) }))
  })
  // Also what is refused at once: it was queued, so nobody hears of it any other way
  try {
    const found = findBackup(backupId, entryId)
    backupAt = found?.entry.at
    const message = await asJob(name, 'restore', job => limited(job, async () => {
      const d = depsOf(deps)
      if (!found?.live || found.name !== name) throw new Error(NO_SUCH)
      return inPlace(found, job, d)
    }))
    console.log(`[backup] ${name}: restored to ${backupAt}${message ? `. ${message}` : ''}`)
    note('ok', message)
  } catch (err) {
    if (!isRemoving(name)) note('failed', textOf(err))
    throw err
  }
}

/** Before 0.26 its system folders were in its own directory, where nothing is loaded: found out half way it would be left with half its data */
function assertMoved(name: string): void {
  const dir = sandboxDir(name), text = dir && readSandboxFileIfAny(dir, 'docker-compose.yml')
  if (text && oldOverlays(text).length) throw new Error(`${name} still has its system folders as before 0.26, so no backup can be loaded into it. Restart it, or see in the log of p9m-executor why it was not moved; or restore this backup as a new sandbox`)
}

/** What still went wrong, or ''. */
async function inPlace(found: FoundBackup, job: Job, d: RestoreDeps): Promise<string> {
  const { name, owner, backupId, entry } = found, signal = job.abort.signal
  // No other job has it: held for a restore, that one failed
  const failed = holdOf(name)
  // It is loaded without its containers: one that could not be made again would stay so
  assertMadeAgain(name)
  assertMoved(name)
  if (failed && failed.reason !== 'restore') throw new HeldError(name, failed)
  // restore-backups was stopped before it could say that there was nothing in it to keep
  if (failed && !failed.safety && failed.remade) throw new Error(`${name} was being brought back from its backups by restore-backups when that was stopped: delete it, then run restore-backups again`)
  if (failed && !failed.safety) throw new Error(`Nothing tells whether what ${name} held was saved before its last restore. Restore this backup as a new sandbox, or ask the administrator`)

  const backup = await look(found, d, signal)
  const sandbox = await orAbort(d.sandbox(name), signal, 0)
  if (!sandbox) throw new Error(`Sandbox not found: ${name}`)
  if (backup.manifest.runtime !== sandbox.runtime) throw new Error(`This backup is of a sandbox with the runtime ${JSON.stringify(backup.manifest.runtime)}, and ${name} has ${JSON.stringify(sandbox.runtime)}`)
  const refusal = imageRefusal(backup.manifest.image, imageIn(parseComposeText(readSandboxFile(sandboxDir(name)!, 'docker-compose.yml'))))
  if (refusal) throw new Error(refusal)
  const volumes = volumesToLoad(name, await orAbort(d.volumes(name), signal, 0), backup)

  // While it still runs most of what it holds is uploaded, so that saving it takes less than BACKUP_MAX_STOP. After an
  // upload under way only the rest is left
  const uploads = !failed && sandbox.status === 'running'
  if (job.upload) await orAbort(uploads ? job.upload.letGo : cancel(job.upload, `${name} is being restored: the upload ahead was ended`), signal, 0)
  signal.throwIfAborted()
  if (uploads) await upload(name, job, d)

  // What an earlier Purgatorium left may still be loading it
  if (failed) await orAbort(d.restic.cleanUp(), signal, 0)
  signal.throwIfAborted()
  // Half-loaded data is not worth saving, and what it held before is. If this fails, it has let the sandbox go
  const safety = failed ? undefined : (await backUpStopped(name, { safety: true, keepHeld: true }, job, d)).id

  const back = () => bringBack(name, owner, { ran: holdOf(name)?.wasRunning ?? false, lateStop: job.using.size ? Promise.allSettled([...job.using]).then(() => {}) : undefined }, job, d)
  let emptied = failed !== null
  try {
    signal.throwIfAborted()
    refuseIfRemoving(name)
    assertMoved(name)
    changeHold(name, 'restore', safety)
    // Its data will not be that of its newest backup. Now, since afterwards that might not be noted
    changeBackupState(name, backupId, s => ({ ...s, ranSinceBackup: true }))
    await load(name, entry.id, volumes.load, job, d, { emptying: () => { emptied = true } })
    volumesReplaced(name)
  } catch (err) {
    if (emptied) {
      fail(name, err)
      throw err
    }
    const stuck = await back()
    throw stuck ? new Error(`${textOf(err)}. The sandbox did not start again: ${stuck}`) : err
  }
  const stuck = await back()
  return [
    ...(volumes.lacks.length ? [`Not restored, since the sandbox does not have these volumes: ${volumes.lacks.join(', ')}`] : []),
    ...(stuck ? [`The sandbox did not start again: ${stuck}`] : []),
  ].join('. ')
}

// ---- As a new sandbox

/** What is said of the host folders of the sandbox it was, which a new one does not get; null: it had none. clone-sandbox.mjs has the same */
export const mountsLeft = (mounts: HostMount[]): string | null => mounts.length
  ? `Its host mounts were not made, since this server's folders may differ (Mounts in its panel): ${mounts.map(m => `${m.host} at ${m.target}${m.readonly ? ' (read-only)' : ''}`).join(', ')}` : null

/**
 * Makes a new sandbox from a backup, left stopped and without backups of its own, as the steps of its job
 * (restoreJobs.ts): looks at the backup (prepared: the settings for the web's create), waits for the web's create and
 * its commit, then loads the data. When it fails the new one is removed, but only one this job is proven to have made
 * (held for it from its first moment); any other stays. How it went is noted with the sandbox the backup is of.
 */
export async function runRestoreAsNew(rj: RestoreJob, deps: Partial<RestoreDeps> = {}): Promise<void> {
  const { name, owner } = rj
  let backupAt: string | undefined, left: string | null = null
  const note = (result: RestoreResult['result'], message?: string) => noting(name, () => {
    const source = sourceOf(rj.backupId)
    // Nothing with another owner's: every admin's sandbox is the admin's own
    if (!source || (source.owner !== owner && !(isAdminOwner(owner) && isAdminOwner(source.owner)))) return
    const lastRestore = resultOf({ ...(backupAt ? { backupAt } : {}), as: name, result, message })
    if (source.live) changeBackupState(source.name, rj.backupId, s => ({ ...s, lastRestore }))
    else changeDeleted(rj.backupId, d => ({ ...d, lastRestore }))
  })
  try {
    // Given up while it waited in the queue: nothing is looked at
    if (rj.phase !== 'preparing') throw new Error(rj.message ?? 'This restore was given up')
    const found = findBackup(rj.backupId, rj.entryId)
    backupAt = found?.entry.at
    const d = depsOf(deps)
    if (!found || (found.owner !== owner && !isAdminOwner(owner))) throw new Error(NO_SUCH)
    if (sandboxDir(name)) throw new Error(`Sandbox already exists: ${name}`)
    left = await asJob(name, 'restore', job => limited(job, () => asNew(found, rj, job, d)))
    finishJob(rj)
    console.log(`[backup] ${name}: made from the backup of ${found.name} of ${backupAt}${left ? `. ${left}` : ''}`)
  } catch (err) {
    failJob(rj, textOf(err))
    note('failed', textOf(err))
    throw err
  }
  note('ok', left ?? undefined)
}

/** The web's create, done: the sandbox name must be the one held for this job, of its owner (and of that incarnation) */
export function acceptCreated(owner: string, a: { jobId: string; name: string; incarnation?: string }): void {
  const rj = ownJob(owner, a.jobId)
  if (a.name !== rj.name) throw refused('INVALID', `This restore makes ${rj.name}, not ${a.name}`)
  if (rj.phase !== 'preparing' && rj.phase !== 'prepared') {
    if (rj.phase === 'failed') {
      // Made too late, or after the web gave up: it stays, held and failed, for its owner to delete
      if (holdOf(a.name)?.restoreJob === rj.id) fail(a.name, new Error(rj.message ?? 'This restore failed'))
      throw refused('BUSY', rj.message ?? 'This restore failed')
    }
    return // told again
  }
  if (rj.phase !== 'prepared') throw refused('BUSY', 'This restore is not prepared yet')
  const dir = sandboxDir(a.name)
  const hold = holdOf(a.name)
  if (!dir || hold?.reason !== 'restore' || hold.restoreJob !== rj.id || dir !== newSandboxDir(owner, a.name)) {
    throw refused('INVALID', `${a.name} is not the sandbox made for this restore`)
  }
  // The incarnation its create made (sandboxOps.ts) is the receipt: the web need not send it, and may not send another
  const incarnation = incarnationOf(a.name, dir)
  if (!rj.incarnation || incarnation !== rj.incarnation || (a.incarnation !== undefined && a.incarnation !== incarnation)) {
    throw refused('INVALID', `${a.name} is not the sandbox made for this restore`)
  }
  rj.phase = 'created'
  rj.created.resolve()
}

/** The web asks for its data to be loaded. Told again: the first answer, nothing done twice */
export function commitRestore(owner: string, jobId: string): { phase: JobPhase } {
  const rj = ownJob(owner, jobId)
  if (rj.phase === 'committed' || rj.phase === 'done' || rj.phase === 'failed') return { phase: rj.phase }
  if (rj.phase !== 'created') throw refused('BUSY', 'Its sandbox is not made yet')
  rj.phase = 'committed'
  rj.committed.resolve()
  return { phase: rj.phase }
}

/** The web could not make its sandbox: why */
export function abandonRestore(owner: string, jobId: string, message: string): void {
  const rj = ownJob(owner, jobId)
  if (rj.phase === 'preparing' || rj.phase === 'prepared') failJob(rj, message)
}

/** Where a job is, for the web that drives it */
export function restoreJobView(owner: string, jobId: string): { phase: JobPhase; name: string; settings?: Record<string, unknown>; message?: string } {
  const rj = ownJob(owner, jobId)
  return { phase: rj.phase, name: rj.name, ...(rj.phase === 'prepared' ? { settings: rj.settings } : {}), ...(rj.message ? { message: rj.message } : {}), ...(isCreating(rj.name) ? { making: true } : {}) }
}

/** How long the web has to commit once it made the sandbox */
const COMMIT_WAIT_MS = 10 * 60_000

/** Returns what differs from the one it was: no host folders, an admin's disk limit, a template removed since, no passwords in the backup */
async function asNew(found: FoundBackup, rj: RestoreJob, job: Job, d: RestoreDeps): Promise<string | null> {
  const signal = job.abort.signal
  const { name, owner, raw } = rj
  const backup = await look(found, d, signal)
  // A VM sandbox's apps are its declared ports, kept in its folder: the new one gets them. Nothing else of the folder
  const declared = listRuntimes().find(r => r.name === backup.manifest.runtime)?.capabilities?.apps === 'declared'
  const ports = declared ? portsOfText(await orAbort(d.restic.readConfig(found.entry.id, 'ports.json', signal), signal, 0)).ports : []
  // Its outgoing rules, without what the admin gave (forCopy); none, or damaged: the new sandbox keeps its own
  const rulesText = await orAbort(d.restic.readConfig(found.entry.id, EGRESS_FILE, signal), signal, 0)
  const role = isAdminOwner(owner) ? 'admin' : 'user'
  // Monitor mode only where its new owner may switch to it
  const admin = rangesStore.get()
  let rules: EgressState | null = null
  try { rules = rulesText === null ? null : forCopy(parseState(rulesText), { mayMonitor: role === 'admin' || admin.ownersMayMonitor, newMode: admin.newMode }) } catch (err) {
    console.error(`[backup] ${name}: the outgoing rules in its backup cannot be read (${textOf(err)}): it has those of a new sandbox`)
  }
  const byAdmin = rj.by?.role === 'admin'
  const mounts = readMounts(await orAbort(d.restic.readConfig(found.entry.id, 'docker-compose.yml', signal), signal, 0) ?? '')
  // The passwords its template generated: its data has them. Its owner here is the one it was of, or an admin (runRestoreAsNew)
  const extras = extrasOf(await orAbort(d.restic.readConfig(found.entry.id, EXTRAS_FILE, signal), signal, 0)) ?? {}
  const generated = Object.keys(extras).length > 0
  const left = [
    mountsLeft(mounts),
    backup.manifest.disk && !byAdmin ? `It has this server's disk limit, not the ${formatBytes(backup.manifest.disk)} the administrator gave the one it was` : null,
    retiredNote(backup.manifest.template),
    generated ? null : noExtrasNote(backup.manifest.template),
  ].filter(Boolean).join('. ') || null
  const settings = { name: raw, create_inner_stack: false, ...settingsFor(backup.manifest, owner, byAdmin, await orAbort(d.host(), signal, 0)) }
  signal.throwIfAborted()
  // Given up while its backup was looked at: never prepared after that
  if (rj.phase !== 'preparing') throw new Error(rj.message ?? 'This restore was given up')
  rj.settings = settings
  rj.phase = 'prepared'
  rj.preparedAt = Date.now()
  rj.prepared.resolve()
  // The web makes it (its quota, keys and creator token), held for this job from its first moment. Only a prepared job
  // runs out: the web that drove it is gone
  const expire = setTimeout(() => { if (rj.phase === 'prepared') failJob(rj, `The new sandbox was not made within an hour. The name ${name} may be taken now: if that sandbox is there, delete it`) }, PREPARED_FOR_MS)
  try { await orAbort(rj.created.promise, signal, 0) } finally { clearTimeout(expire) }
  // Its owner's folder, its hold, the incarnation its create made: anything else of the name is never filled, freed or
  // discarded by this job
  const ours = () => {
    const dir = sandboxDir(name)
    return holdOf(name)?.restoreJob === rj.id && dir === newSandboxDir(owner, name) && !!rj.incarnation && incarnationOf(name, dir) === rj.incarnation
  }
  const late = setTimeout(() => failJob(rj, 'Its data was not asked for in time'), COMMIT_WAIT_MS)
  try { await orAbort(rj.committed.promise, signal, 0) } catch (err) {
    // Made, never filled: it stays held and failed for its owner to delete, nothing is discarded unasked
    if (ours()) fail(name, err)
    throw err
  } finally { clearTimeout(late) }

  // From here on it is there, made for this job, and goes if this fails
  try {
    signal.throwIfAborted()
    refuseIfRemoving(name)
    if (!ours()) throw new Error(`${name} is no longer held for this restore`)
    if (backup.manifest.title) writeTitleTo(sandboxDir(name)!, backup.manifest.title)
    if (ports.length) writePorts(name, ports, { dir: sandboxDir(name)!, instance: raw, domain: appsDomain() })
    if (rules) {
      writeState(name, rules)
      // Envoy's file for its mode, before it is first started
      if (gatewayOf(name)) await applyMode(name)
    }
    await matchSystemFolders(name, found.entry.id, backup.volumes, d, signal)
    const volumes = volumesToLoad(name, await orAbort(d.volumes(name), signal, 0), backup)
    if (volumes.lacks.length) throw new Error(`This backup has volumes that a new sandbox does not have: ${volumes.lacks.join(', ')}`)
    await load(name, found.entry.id, volumes.load, job, d, { another: true })
    if (generated) writeSandboxFileAtomic(sandboxDir(name)!, EXTRAS_FILE, JSON.stringify(extrasForNew(extras, rawNameOf(found.name) ?? found.name, raw)), WEB_READS)
    // Let go only if it is still the job's sandbox (and on each try)
    const stuck = await tries(async () => {
      if (!ours()) throw new Error(`${name} is no longer held for this restore`)
      releaseHold(name)
    })
    if (stuck) throw new Error(stuck)
    return left
  } catch (err) {
    const proven = ours()
    if (proven) fail(name, err)
    if (isRemoving(name) || !proven) throw err // its owner deletes it; one not proven ours is never discarded
    try {
      if (job.using.size) throw new Error('it is still being loaded')
      await within(stillUsing(job, d.discard(name)), DISCARD_LIMIT_MS)
    } catch (e) {
      console.error(`[backup] ${name}: cannot be removed:`, textOf(e))
      throw new Error(`${textOf(err)}. ${name} could not be removed: delete it`)
    }
    throw err
  }
}

/**
 * For POST /sandboxes, which checks them like anyone's: the manifest's settings, within what this owner may ask for. The
 * disk limit an admin gave goes along only when an admin restores it: a user could have it as often as they restore.
 */
function settingsFor(m: Manifest, owner: string, byAdmin: boolean, host: Limits): Record<string, unknown> {
  assertMakeable(m)
  const most = [host, ...(isAdminOwner(owner) ? [] : [resourceDefaults().ceiling])]
  const atMost = (key: keyof Limits, value: number) => Math.min(value, ...most.map(l => l[key]))
  return {
    runtime: m.runtime,
    template: m.template,
    ...(m.limits ? { cpus: atMost('cpus', m.limits.cpus), memory: `${Math.floor(atMost('memory', m.limits.memory) / 1024 ** 2)}m` } : {}),
    ...(m.disk && byAdmin ? { disk: diskText(m.disk) } : {}),
    ...(m.idleTimeout ? { idle_timeout: cappedSleepDefault('idle_timeout', m.idleTimeout, owner) } : {}),
    ...(m.deepSleepAfter ? { deep_sleep_after: cappedSleepDefault('deep_sleep_after', m.deepSleepAfter, owner) } : {}),
  }
}

/** Throws when this server cannot make a sandbox the backup's data can be loaded into: its runtime, image and template. */
export function assertMakeable(m: Pick<Manifest, 'runtime' | 'image' | 'template'>): void {
  const runtime = listRuntimes().find(r => r.name === m.runtime)
  if (!runtime) throw new Error(oldRuntime(m.runtime) ?? `This backup is of a sandbox with the runtime ${JSON.stringify(m.runtime)}, which this server does not have`)
  const refusal = imageRefusal(m.image, imageIn(runtime.docker_compose))
  if (refusal) throw new Error(refusal)
  if (!templateForData(m.template)) throw new Error(`This backup is of a sandbox made from the template ${JSON.stringify(m.template)}, which this server no longer has: the administrator has to put it back`)
}
