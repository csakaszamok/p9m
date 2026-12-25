import fs from 'fs'
import path from 'path'
import { canAccess } from '../canAccess'
import { isAdminOwner } from '../allowlist'
import type { Principal } from '../principal'
import yaml from 'js-yaml'
import { composePathOf } from '../sleepSettings'
import { listSandboxDirs, unsureOwner, type SandboxDirEntry } from '../sandboxPaths'
import { backupState, deletedSandboxes, type BackupEntry, type DeletedSandbox } from './state'

/** Who may do what with a sandbox's backups, and whose a backup is. */

export type BackupAction = 'see' | 'enable' | 'disable' | 'now' | 'restore_in_place' | 'restore_as_new'
/** session: someone signed in on the users' Backups page; principal: a caller of the API (the admin, a token, a user in the console) */
export type Actor = { kind: 'session'; sub: string } | { kind: 'principal'; p: Principal }

/** A qemu sandbox: its data is one disk image of the VM, which backups do not handle yet */
export function isQemu(name: string): boolean {
  try {
    const doc = yaml.load(fs.readFileSync(composePathOf(name), 'utf8')) as { services?: { sandbox?: { labels?: Record<string, unknown> } } } | null
    return doc?.services?.sandbox?.labels?.['p9m.runtime'] === 'qemu'
  } catch { return false }
}

const NO_SANDBOX = 'You have no such sandbox'

/** The admin, if that is who it is. */
export const adminOf = (actor: Actor): Principal | null => actor.kind === 'principal' && actor.p.role === 'admin' && actor.p.via !== 'token' ? actor.p : null

/**
 * Whether someone may do this with the backups of that owner's sandbox. sandbox: its name, without which a token limited
 * to one sandbox may nothing. A restore needs claimRestore (claim.ts), also for the admin and another's with their permission.
 */
export function mayBackup(actor: Actor, owner: string, action: BackupAction, sandbox?: string): boolean {
  if (actor.kind === 'session') return actor.sub === owner
  // Signed in in the console (USER_CONSOLE): as on the Backups page
  if (actor.p.via === 'session' && actor.p.role === 'user') return actor.p.sub === owner
  // As for copying, every admin's sandbox is the admin's own
  if (adminOf(actor)) return action === 'enable' || action === 'restore_as_new' ? isAdminOwner(owner) : true
  return action === 'see' && canAccess(actor.p, owner, sandbox)
}

/** The same of a deleted sandbox's. One that may be another's (unsureOwner) is the admin's alone */
export const mayDeleted = (actor: Actor, owner: string, action: BackupAction): boolean => (!unsureOwner(owner) || adminOf(actor) !== null) && mayBackup(actor, owner, action)

/** The sandbox with a backup id. live: it is there; otherwise it was deleted, and `name` may be another's by now. */
export interface BackupSource { backupId: string; name: string; owner: string; live: boolean; backups: BackupEntry[] }

/** By its id, never by a name; null when it is nobody's. */
export function sourceOf(backupId: string): BackupSource | null {
  const live = listSandboxDirs().flatMap(({ name, owner }) => {
    try {
      const state = backupState(name)
      return state?.backupId === backupId ? [{ backupId, name, owner, live: true, backups: state.backups }] : []
    } catch { return [] } // damaged: it cannot be told whose
  })
  // Two with one id (a directory copied by hand): the same
  if (live.length) return live.length === 1 ? live[0] : null
  const deleted = deletedSandboxes().find(d => d.backupId === backupId)
  if (!deleted || typeof deleted.owner !== 'string' || !deleted.owner) return null
  return { backupId, name: deleted.name, owner: deleted.owner, live: false, backups: deleted.backups }
}

export const maySource = (actor: Actor, s: Pick<BackupSource, 'owner' | 'name' | 'live'>, action: BackupAction): boolean =>
  s.live ? mayBackup(actor, s.owner, action, s.name) : mayDeleted(actor, s.owner, action)

/** A backup that is offered, and whose it is. */
export type FoundBackup = Omit<BackupSource, 'backups'> & { entry: BackupEntry }

export function findBackup(backupId: string, entryId: string): FoundBackup | null {
  const source = sourceOf(backupId)
  const entry = source?.backups.find(b => b.id === entryId)
  if (!source || !entry) return null
  const { backups: _, ...rest } = source
  return { ...rest, entry }
}

/**
 * Why someone does not get what they ask for; the message is for them. NOT_FOUND: there is no such sandbox, or it is none
 * of theirs. url: where the owner gives the permission that is missing
 */
export class RefusedError extends Error {
  constructor(readonly code: 'OFF' | 'NOT_FOUND' | 'NO_BACKUP' | 'NOT_ALLOWED' | 'CONSENT_REQUIRED' | 'INVALID' | 'BUSY' | 'UNAVAILABLE', message: string, readonly url?: string) { super(message) }
}

/** The sandboxes whose backups someone may see. Without its compose file nothing says whose one is. */
export function sandboxesFor(actor: Actor): SandboxDirEntry[] {
  return listSandboxDirs().filter(e => mayBackup(actor, e.owner, 'see', e.name) && fs.existsSync(path.join(e.dir, 'docker-compose.yml')))
}

/** The same of those that were deleted, with backups left. */
export function deletedFor(actor: Actor): DeletedSandbox[] {
  return deletedSandboxes().filter(d => typeof d.owner === 'string' && d.owner !== '' && mayDeleted(actor, d.owner, 'see') && d.backups.length > 0)
}

/** One of them; someone else's is reported exactly like a missing one. */
export function sandboxFor(actor: Actor, name: string, action: BackupAction): SandboxDirEntry {
  const sandbox = sandboxesFor(actor).find(e => e.name === name)
  if (!sandbox) throw new RefusedError('NOT_FOUND', NO_SANDBOX)
  if (!mayBackup(actor, sandbox.owner, action, name)) throw new RefusedError('NOT_ALLOWED', 'Only its owner can do this, signed in in the browser')
  return sandbox
}

/** Whose backups have this id, deleted or not; the same. */
export function sourceFor(actor: Actor, backupId: string): BackupSource {
  const source = sourceOf(backupId)
  if (!source || !maySource(actor, source, 'see')) throw new RefusedError('NOT_FOUND', NO_SANDBOX)
  return source
}
