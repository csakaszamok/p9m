import { isAdminOwner } from '../allowlist'
import { parseComposeText } from '../composeCache'
import { takeDownNow } from '../deepSleep'
import { measurementDone } from '../diskUsage'
import { hostResources } from '../docker'
import { formatDuration } from '../duration'
import { changeHold, failHold, HeldError, holdOf, holdSandbox, releaseHold } from '../hold'
import { foxgloveVersion, older } from '../imageMigration'
import { sandboxName } from '../naming'
import type { Principal } from '../principal'
import { isRemoving, refuseIfRemoving } from '../removing'
import { resourceDefaults, type Limits } from '../resources'
import { listRuntimes } from '../runtimeLoader'
import { sandboxService } from '../sandbox'
import { createSandboxRequest } from '../sandboxCreate'
import { readSandboxFile } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { cappedSleepDefault, normalizeDeepSleepAfter, normalizeIdleTimeout } from '../sleepSettings'
import { listTemplates } from '../templateLoader'
import { findBackup, sourceOf, type FoundBackup } from './access'
import { GRACE_MS, orAbort, within } from './limit'
import { asJob, backUpStopped, bringBack, endUpload, stillUsing, textOf, tries, withDefaults, type Job, type RunDeps } from './run'
import { changeBackupState, changeDeleted, MANIFEST_FILE, type RestoreResult } from './state'

/**
 * Restoring a backup, in place or as a new sandbox. Nothing is emptied before what it held is saved, and the backup was
 * looked at; from the first volume that is emptied until the last one is loaded the sandbox stays held, whatever happens.
 * Who may: claimRestore (access.ts), before.
 */

/** What a restore works with; tests replace it. */
export interface RestoreDeps extends RunDeps {
  /** Removes its containers, as deep sleep does */
  down: (name: string) => Promise<void>
  /** POST /sandboxes */
  create: (p: Principal, body: Record<string, unknown>) => Promise<Response>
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
    create: deps.create ?? createSandboxRequest,
    discard: deps.discard ?? (name => sandboxService.discardSandbox(name)),
    host: deps.host ?? hostResources,
  }
}

const NO_SUCH = 'There is no such backup'

/** Not AbortSignal.timeout: it can be garbage collected, and then never fires (Node 22). */
async function limited<T>(job: Job, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => job.abort.abort(new Error(`Given up: it took longer than ${formatDuration(LIMIT_MS)}`)), LIMIT_MS)
  try { return await work() } finally { clearTimeout(timer) }
}

/** For the page: in backup.json, or with the deleted sandbox, whichever its backups are with by now. */
function noteRestore({ backupId, entry }: FoundBackup, how: Pick<RestoreResult, 'result' | 'as'> & { message?: string | null }): void {
  const lastRestore: RestoreResult = {
    at: new Date().toISOString(), backupAt: entry.at, ...(how.as ? { as: how.as } : {}), result: how.result,
    ...(how.message ? { message: how.message.slice(0, 1000) } : {}),
  }
  try {
    const source = sourceOf(backupId)
    if (source?.live) changeBackupState(source.name, backupId, s => ({ ...s, lastRestore }))
    else if (source) changeDeleted(backupId, d => ({ ...d, lastRestore }))
  } catch (err) { console.error(`[backup] ${backupId}: cannot note how its restore went:`, textOf(err)) }
}

// ---- The backup

/** Written by Purgatorium (writeManifest in run.ts), but it comes from the storage: every field is checked. */
interface Manifest {
  owner: string
  backupId: string
  runtime: string
  template: string
  image: string
  /** Null: none that can be used, so the default */
  limits: Limits | null
  idleTimeout: string | null
  deepSleepAfter: string | null
}

const isAbove0 = (v: unknown): v is number => typeof v === 'number' && isFinite(v) && v > 0

function readManifest(text: string | null): Manifest {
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
    idleTimeout: normalizeIdleTimeout(m?.idle_timeout), deepSleepAfter: normalizeDeepSleepAfter(m?.deep_sleep_after),
  }
  if (m?.format !== 1) throw new Error("This backup's manifest is of a format that this Purgatorium does not know")
  return manifest
}

/** A backup in the storage. volumes: by their suffix */
interface Backup { manifest: Manifest; volumes: string[] }

/** Everything about the backup that can be wrong, before anything is done. */
async function look({ backupId, owner, entry }: FoundBackup, d: RestoreDeps, signal: AbortSignal): Promise<Backup> {
  await orAbort(d.restic.ready(), signal, 0)
  const snapshots = await orAbort(d.restic.snapshots({ backupId, signal }), signal, 0)
  const there = snapshots.some(s => s.id === entry.id && s.host === backupId && (s.tags.includes('p9m:backup') || s.tags.includes('p9m:safety')))
  if (!there) throw new Error('This backup is no longer in the storage')
  const manifest = readManifest(await orAbort(d.restic.readConfig(entry.id, MANIFEST_FILE, signal), signal, 0))
  if (manifest.backupId !== backupId || manifest.owner !== owner) throw new Error('This backup is of another sandbox')
  return { manifest, volumes: await orAbort(d.restic.volumesIn(entry.id, signal), signal, 0) }
}

/**
 * Why a sandbox with the image `serverImage` cannot be given the data of one with `manifestImage`; null when it can. A
 * newer image of the same kind can, as Purgatorium moves sandboxes to newer ones with their data.
 */
export function imageRefusal(manifestImage: string, serverImage: string | null): string | null {
  if (manifestImage === serverImage) return null
  const kind = (image: string) => /-(\w+)$/.exec(image)?.[1]
  const then = foxgloveVersion(manifestImage), now = foxgloveVersion(serverImage)
  if (!then || !now || kind(manifestImage) !== kind(serverImage!)) {
    return `This backup is of the sandbox image ${manifestImage}, whose data cannot be used with ${serverImage ?? 'any image here'}`
  }
  if (older(then, now) <= 0) return null
  return `This backup needs the sandbox image ${then.join('.')} or newer, and here it is ${now.join('.')}: Purgatorium has to be updated first`
}

function imageIn(compose: unknown): string | null {
  const image = (compose as { services?: { sandbox?: { image?: unknown } } } | null)?.services?.sandbox?.image
  return typeof image === 'string' ? image : null
}

/** The sandbox's volumes that are in the backup; the others are left as they are. */
function volumesToLoad(name: string, volumes: string[], backup: Backup): Array<{ volume: string; suffix: string }> {
  const load = backup.volumes.map(suffix => ({ volume: `${name}_${suffix}`, suffix })).filter(v => volumes.includes(v.volume))
  if (!load.length) throw new Error(`This backup has none of the volumes of ${name}`)
  return load
}

/** Into a held sandbox, whose containers are removed: nothing can start it. emptying: from now on its data is not whole. */
async function load(name: string, snapshot: string, volumes: Array<{ volume: string; suffix: string }>, job: Job, d: RestoreDeps, emptying = () => {}): Promise<void> {
  const signal = job.abort.signal
  await orAbort(measurementDone(name), signal, 0) // its container has a volume open
  await orAbort(stillUsing(job, d.down(name)), signal, GRACE_MS)
  for (const { volume, suffix } of volumes) {
    signal.throwIfAborted()
    refuseIfRemoving(name)
    emptying()
    await orAbort(stillUsing(job, d.restic.restoreVolume({ snapshot, suffix, volume, signal })), signal, GRACE_MS)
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
  await endUpload(name, 'restored')
  await asJob(name, 'restore', job => limited(job, async () => {
    const d = depsOf(deps)
    const found = findBackup(backupId, entryId)
    if (!found?.live || found.name !== name) throw new Error(NO_SUCH)
    try {
      const stuck = await inPlace(found, job, d)
      const notStarted = stuck && `The sandbox did not start again: ${stuck}`
      console.log(`[backup] ${name}: restored to ${found.entry.at}${notStarted ? `. ${notStarted}` : ''}`)
      noteRestore(found, { result: 'ok', message: notStarted })
    } catch (err) {
      if (!isRemoving(name)) noteRestore(found, { result: 'failed', message: textOf(err) })
      throw err
    }
  }))
}

/** Why it did not start again, or null. */
async function inPlace(found: FoundBackup, job: Job, d: RestoreDeps): Promise<string | null> {
  const { name, owner, backupId, entry } = found, signal = job.abort.signal
  // No other job has it: held for a restore, that one failed
  const failed = holdOf(name)
  if (failed && failed.reason !== 'restore') throw new HeldError(name, failed)
  if (failed && !failed.safety) throw new Error(`Nothing tells whether what ${name} held was saved before its last restore. Restore this backup as a new sandbox, or ask the administrator`)

  const backup = await look(found, d, signal)
  const sandbox = await orAbort(d.sandbox(name), signal, 0)
  if (!sandbox) throw new Error(`Sandbox not found: ${name}`)
  if (backup.manifest.runtime !== sandbox.runtime) throw new Error(`This backup is of a sandbox with the runtime ${JSON.stringify(backup.manifest.runtime)}, and ${name} has ${JSON.stringify(sandbox.runtime)}`)
  const refusal = imageRefusal(backup.manifest.image, imageIn(parseComposeText(readSandboxFile(sandboxDir(name)!, 'docker-compose.yml'))))
  if (refusal) throw new Error(refusal)
  const volumes = volumesToLoad(name, await orAbort(d.volumes(name), signal, 0), backup)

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
    changeHold(name, 'restore', safety)
    // Its data will not be that of its newest backup. Now, since afterwards that might not be noted
    changeBackupState(name, backupId, s => ({ ...s, ranSinceBackup: true }))
    await load(name, entry.id, volumes, job, d, () => { emptied = true })
  } catch (err) {
    if (emptied) {
      fail(name, err)
      throw err
    }
    const stuck = await back()
    throw stuck ? new Error(`${textOf(err)}. The sandbox did not start again: ${stuck}`) : err
  }
  return back()
}

// ---- As a new sandbox

/**
 * Makes a new sandbox from a backup, left stopped and without backups of its own; its full name. owner: the new one's.
 * That is the owner of the backup, or an admin. When it fails the new one is removed.
 */
export async function restoreAsNew(from: { backupId: string; entryId: string }, newRawName: string, owner: string, deps: Partial<RestoreDeps> = {}): Promise<string> {
  const d = depsOf(deps)
  const found = findBackup(from.backupId, from.entryId)
  if (!found || (found.owner !== owner && !isAdminOwner(owner))) throw new Error(NO_SUCH)
  const raw = newRawName.trim().slice(0, 100), name = sandboxName(raw) // what is too long is refused as a name
  try {
    if (sandboxDir(name)) throw new Error(`Sandbox already exists: ${name}`)
    await asJob(name, 'restore', job => limited(job, () => asNew(found, raw, name, owner, job, d)))
  } catch (err) {
    noteRestore(found, { as: name, result: 'failed', message: textOf(err) })
    throw err
  }
  console.log(`[backup] ${name}: made from the backup of ${found.name} of ${found.entry.at}`)
  noteRestore(found, { as: name, result: 'ok' })
  return name
}

async function asNew(found: FoundBackup, raw: string, name: string, owner: string, job: Job, d: RestoreDeps): Promise<void> {
  const signal = job.abort.signal
  const backup = await look(found, d, signal)
  const role = isAdminOwner(owner) ? 'admin' : 'user'
  const body = { name: raw, create_inner_stack: false, ...settingsFor(backup.manifest, owner, await orAbort(d.host(), signal, 0)) }
  signal.throwIfAborted()
  const created = await orAbort(stillUsing(job, d.create({ sub: owner, role, via: 'session' }, body)), signal, GRACE_MS)
  if (!created.ok) throw new Error(((await created.json().catch(() => ({}))) as { error?: string }).error ?? `${name} could not be made`)

  // From here on it is there, and goes if this fails
  try {
    signal.throwIfAborted()
    refuseIfRemoving(name)
    holdSandbox(name, 'restore', false)
    await load(name, found.entry.id, volumesToLoad(name, await orAbort(d.volumes(name), signal, 0), backup), job, d)
    const stuck = await tries(async () => { releaseHold(name) })
    if (stuck) throw new Error(stuck)
  } catch (err) {
    fail(name, err)
    if (isRemoving(name)) throw err // its owner deletes it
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

/** For POST /sandboxes, which checks them like anyone's: the manifest's settings, within what this owner may ask for. */
function settingsFor(m: Manifest, owner: string, host: Limits): Record<string, unknown> {
  const runtime = listRuntimes().find(r => r.name === m.runtime)
  if (!runtime) throw new Error(`This backup is of a sandbox with the runtime ${JSON.stringify(m.runtime)}, which this server does not have`)
  const refusal = imageRefusal(m.image, imageIn(runtime.docker_compose))
  if (refusal) throw new Error(refusal)
  if (!listTemplates().some(t => t.name === m.template)) throw new Error(`This backup is of a sandbox made from the template ${JSON.stringify(m.template)}, which this server no longer has: the administrator has to put it back`)
  const most = [host, ...(isAdminOwner(owner) ? [] : [resourceDefaults().ceiling])]
  const atMost = (key: keyof Limits, value: number) => Math.min(value, ...most.map(l => l[key]))
  return {
    runtime: m.runtime,
    template: m.template,
    ...(m.limits ? { cpus: atMost('cpus', m.limits.cpus), memory: `${Math.floor(atMost('memory', m.limits.memory) / 1024 ** 2)}m` } : {}),
    ...(m.idleTimeout ? { idle_timeout: cappedSleepDefault('idle_timeout', m.idleTimeout, owner) } : {}),
    ...(m.deepSleepAfter ? { deep_sleep_after: cappedSleepDefault('deep_sleep_after', m.deepSleepAfter, owner) } : {}),
  }
}
