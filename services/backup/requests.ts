import { isAdminOwner } from '../allowlist'
import { refuseOthersName, wasNobodys } from '../executor/nameOwners'
import { holdOf } from '../hold'
import { RAW_NAME, rawNameOf, sandboxName } from '../naming'
import type { Principal } from '../principal'
import { isRemoving } from '../removing'
import { freeRawName } from '../sandboxNames'
import { sandboxDir } from '../sandboxPaths'
import { isQemu, RefusedError, sandboxFor, sourceFor, sourceOf, type Actor, type BackupAction, type BackupSource } from './access'
import { claimRestore } from './claim'
import { backupConfig, type BackupConfig } from './config'
import { restoreInPlace, runRestoreAsNew } from './restore'
import { failJob, jobFor, makingFrom, newJob } from './restoreJobs'
import { jobOf } from './run'
import { scheduleError, type Schedule } from './schedule'
import { askedOf, backUpNow, backupsLeftOff, queueRestore } from './scheduler'
import { backupState, FOREIGN_TEXT, newBackupState } from './state'
import { changeBackupState, writeBackupState } from './stateWrite'
import { QEMU_NO_BACKUPS } from './words'

/**
 * What someone asks for, on the Backups page or the API: every check is here, so that no route can leave one out.
 * RefusedError: they do not get it, and nothing was changed.
 */

function config(): BackupConfig {
  const c = backupConfig()
  if (!c) throw new RefusedError('OFF', 'Backups are off on this server')
  return c
}

function notLeftOff(): void {
  if (backupsLeftOff()) throw new RefusedError('NOT_ALLOWED', 'No backup is made or restored now: Purgatorium did not get through its start. The admin finds in the log of p9m-executor why')
}

/** Backups of a qemu sandbox are refused for now */
function notQemu(name: string): void {
  if (isQemu(name)) throw new RefusedError('NOT_ALLOWED', QEMU_NO_BACKUPS)
}

function notRemoving(name: string): void {
  if (isRemoving(name)) throw new RefusedError('BUSY', 'It is being deleted')
}

/** Its last restore failed: it stays held until one succeeds. */
export const restoreFailed = (name: string): boolean => holdOf(name)?.reason === 'restore' && jobOf(name) !== 'restore'

/** What is being done with a sandbox, or waits: nothing else can be begun meanwhile. An upload ahead does not count. */
export function underWay(name: string): 'backup' | 'restore' | null {
  const job = jobOf(name), asked = askedOf(name)
  if (job === 'restore' || asked === 'restore') return 'restore'
  return job === 'stopped' || asked === 'backup' || holdOf(name)?.reason === 'backup' ? 'backup' : null
}

const busy = (what: 'backup' | 'restore') => new RefusedError('BUSY', `It is being ${what === 'backup' ? 'backed up' : 'restored'}: try again when that is done`)

function notBusy(name: string): void {
  const what = underWay(name)
  if (what) throw busy(what)
}

// ---- The settings

/** Turns a sandbox's backups on, or changes when. From now on: not for a time that has passed. */
export function turnOn(actor: Actor, name: string, { cron, timeZone }: Schedule): void {
  const { minIntervalMs } = config()
  const { owner } = sandboxFor(actor, name, 'enable')
  notQemu(name)
  notRemoving(name)
  const now = new Date(), schedule = { cron: cron.trim().replace(/\s+/g, ' '), timeZone }
  const error = scheduleError(schedule, isAdminOwner(owner) ? null : minIntervalMs, now)
  if (error) throw new RefusedError('INVALID', error)
  const state = backupState(name)
  // A new one being made from a backup: if that fails it is removed
  if (!state && holdOf(name)?.reason === 'restore') throw busy('restore')
  if (state?.foreign) throw new RefusedError('NOT_ALLOWED', FOREIGN_TEXT)
  if (state) changeBackupState(name, state.backupId, s => ({ ...s, enabled: true, enabledAt: now.toISOString(), schedule }))
  else writeBackupState(name, newBackupState(schedule, now))
}

/** The backups it has stay. */
export function turnOff(actor: Actor, name: string): void {
  config()
  sandboxFor(actor, name, 'disable')
  notRemoving(name)
  const state = backupState(name)
  if (state) changeBackupState(name, state.backupId, s => ({ ...s, enabled: false }))
}

// ---- Back up now

export function askBackup(actor: Actor, name: string): void {
  config()
  sandboxFor(actor, name, 'now')
  notLeftOff()
  notQemu(name)
  notRemoving(name)
  const state = backupState(name)
  if (!state) throw new RefusedError('INVALID', 'Turn its backups on first')
  if (state.foreign) throw new RefusedError('NOT_ALLOWED', FOREIGN_TEXT)
  notBusy(name)
  if (holdOf(name)) throw new RefusedError('BUSY', 'Its last restore did not finish: restore one of its backups first')
  if (backUpNow(name) === 'already') throw busy('backup')
}

// ---- Restoring

/** typed: its name, as the owner typed it, to confirm; null where nobody is asked for that. Nobody gives the new one a
 * name: the server makes it, or, underOldName, it is the removed sandbox's own, from the backup's record */
export type RestoreWay = { how: 'restore_in_place'; typed: string | null } | { how: 'restore_as_new'; underOldName?: true }

/** The new sandboxes being made for this owner from the backups with this id. */
export const beingMade = makingFrom

/** A sandbox is there under this name, or one is being made, restored or removed */
const taken = (name: string): boolean => !!(sandboxDir(name) || isRemoving(name) || jobOf(name) || askedOf(name) || jobFor(name))

/** Whether a restore under this name would meet a sandbox */
export const nameInUse = (name: string): boolean => taken(name)

/** Whose the names are may not be readable just now: said so (503), not as a fault of what was asked */
function unreadable(err: unknown): never {
  if ((err as { status?: unknown } | null)?.status === 503) throw new RefusedError('UNAVAILABLE', (err as Error).message)
  throw err
}

/** A new sandbox's name, as a create draws one, and never a removed one's */
function drawnName(): string {
  for (let i = 0; i < 3; i++) {
    const raw = freeRawName()
    if (!raw) break
    try { if (!taken(sandboxName(raw)) && wasNobodys(raw)) return raw } catch (err) { unreadable(err) }
  }
  throw new RefusedError('BUSY', 'No free sandbox name was found: try again')
}

/** The removed sandbox's own name, for who restores it under that */
function oldName(source: BackupSource, owner: string): string {
  if (source.live) throw new RefusedError('INVALID', `There is a sandbox named ${rawNameOf(source.name) ?? source.name} already`)
  const raw = rawNameOf(source.name) ?? ''
  // The record comes from a file: the same check as of any name
  if (!RAW_NAME.test(raw)) throw new RefusedError('INVALID', 'Its old name cannot be used on this server: restore it as a new sandbox under a new name')
  if (taken(sandboxName(raw))) throw new RefusedError('INVALID', `There is a sandbox named ${raw} already`)
  try { refuseOthersName(raw, owner) } catch (err) {
    // Its own words say "choose another", which nobody can here
    if ((err as { code?: unknown } | null)?.code === 'NAME_OWNED') throw new RefusedError('INVALID', `${raw} belongs to another user's removed sandbox: restore it under a new name, or ask the admin to free it`)
    unreadable(err)
  }
  return raw
}

const gone = () => new RefusedError('NO_BACKUP', 'This backup is no longer there')

function sourceOfSandbox(actor: Actor, name: string, action: BackupAction): BackupSource {
  sandboxFor(actor, name, action)
  const state = backupState(name)
  const source = state && sourceOf(state.backupId)
  if (!source || source.name !== name) throw gone()
  return source
}

/**
 * Begins a restore, of a sandbox's backup or of one found by its backup id (a deleted sandbox's). The name of the sandbox
 * that is restored, or made; jobId: of a restore as new, which the web goes on with (restoreJobs.ts). How it went is in
 * lastRestore (state.ts). by: who asks, as their proof said (an Actor of a session is only its name).
 */
export function askRestore(actor: Actor, of: { sandbox: string } | { backupId: string }, entryId: string, way: RestoreWay, by?: Principal): { name: string; jobId?: string } {
  config()
  const source = 'sandbox' in of ? sourceOfSandbox(actor, of.sandbox, way.how === 'restore_in_place' ? way.how : 'see') : sourceFor(actor, of.backupId)
  if (!source.backups.some(b => b.id === entryId)) throw gone()
  notLeftOff()
  if (source.live) {
    notRemoving(source.name)
    notBusy(source.name)
  }
  const inPlace = way.how === 'restore_in_place'
  if (inPlace && source.live) notQemu(source.name)
  const owner = actor.kind === 'session' ? actor.sub : actor.p.sub
  let name = source.name, raw = ''
  if (way.how === 'restore_as_new') {
    raw = way.underOldName ? oldName(source, owner) : drawnName()
    name = sandboxName(raw)
  } else if (source.live && backupState(name)?.foreign && !restoreFailed(name)) {
    // It begins with a backup of what the sandbox holds; after a failed one there is none
    throw new RefusedError('NOT_ALLOWED', FOREIGN_TEXT)
  }
  if (inPlace && source.live && way.typed !== null) {
    const short = rawNameOf(name) ?? name
    if (![name, short].includes(way.typed.trim())) throw new RefusedError('INVALID', `Type its name, ${short}, to restore it in place`)
  }
  // Before the claim: a full list of jobs refuses without using up the permission
  const rj = inPlace ? null : newJob({ owner, backupId: source.backupId, entryId, raw, name, by })
  let backupId: string
  // Last, since it uses up the owner's permission
  try { ({ backupId } = claimRestore(actor, { backupId: source.backupId, entryId }, way.how)) } catch (err) {
    if (rj) failJob(rj, err instanceof Error ? err.message : String(err))
    throw err
  }
  if (inPlace) {
    if (queueRestore(name, () => restoreInPlace(name, backupId, entryId)) === 'already') throw busy('restore')
    return { name }
  }
  if (queueRestore(name, () => runRestoreAsNew(rj!)) === 'already') {
    failJob(rj!, 'It is being restored already')
    throw busy('restore')
  }
  return { name, jobId: rj!.id }
}
