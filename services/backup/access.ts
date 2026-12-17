import fs from 'fs'
import path from 'path'
import { canAccess } from '../access'
import { isAdminOwner } from '../allowlist'
import { recordCopy, takeCopyConsent } from '../copyConsent'
import type { Principal } from '../principal'
import yaml from 'js-yaml'
import { composePathOf } from '../sleepSettings'
import { listSandboxDirs, type SandboxDirEntry } from '../sandboxPaths'
import { userUrl } from '../userHost'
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
const adminOf = (actor: Actor): Principal | null => actor.kind === 'principal' && actor.p.role === 'admin' && actor.p.via !== 'token' ? actor.p : null

/**
 * Whether someone may do this with the backups of that owner's sandbox. sandbox: its name, without which a token limited
 * to one sandbox may nothing. A restore needs claimRestore, also for the admin and another's with their permission.
 */
export function mayBackup(actor: Actor, owner: string, action: BackupAction, sandbox?: string): boolean {
  if (actor.kind === 'session') return actor.sub === owner
  // Signed in in the console (USER_CONSOLE): as on the Backups page
  if (actor.p.via === 'session' && actor.p.role === 'user') return actor.p.sub === owner
  // As for copying, every admin's sandbox is the admin's own
  if (adminOf(actor)) return action === 'enable' || action === 'restore_as_new' ? isAdminOwner(owner) : true
  return action === 'see' && canAccess(actor.p, owner, sandbox)
}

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
  constructor(readonly code: 'OFF' | 'NOT_FOUND' | 'NO_BACKUP' | 'NOT_ALLOWED' | 'CONSENT_REQUIRED' | 'INVALID' | 'BUSY', message: string, readonly url?: string) { super(message) }
}

/** The sandboxes whose backups someone may see. Without its compose file nothing says whose one is. */
export function sandboxesFor(actor: Actor): SandboxDirEntry[] {
  return listSandboxDirs().filter(e => mayBackup(actor, e.owner, 'see', e.name) && fs.existsSync(path.join(e.dir, 'docker-compose.yml')))
}

/** The same of those that were deleted, with backups left. */
export function deletedFor(actor: Actor): DeletedSandbox[] {
  return deletedSandboxes().filter(d => typeof d.owner === 'string' && d.owner !== '' && mayBackup(actor, d.owner, 'see') && d.backups.length > 0)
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
  if (!source || !mayBackup(actor, source.owner, 'see', source.live ? source.name : undefined)) throw new RefusedError('NOT_FOUND', NO_SANDBOX)
  return source
}

/**
 * The backup someone asks to restore, if they may: the one thing to call before restoreInPlace or restoreAsNew. It uses
 * up the owner's permission where the admin needs one, so it comes last of what is checked.
 */
export function claimRestore(actor: Actor, { backupId, entryId }: { backupId: string; entryId: string }, how: 'restore_in_place' | 'restore_as_new'): FoundBackup {
  const found = findBackup(backupId, entryId)
  // Someone else's is reported exactly like a missing one
  if (!found || !mayBackup(actor, found.owner, 'see', found.live ? found.name : undefined)) throw new RefusedError('NOT_FOUND', 'There is no such backup')
  if (how === 'restore_in_place' && !found.live) throw new RefusedError('NOT_ALLOWED', 'Its sandbox was deleted: this backup can be restored as a new sandbox')
  const may = mayBackup(actor, found.owner, how), admin = adminOf(actor)
  if (how === 'restore_in_place' || !admin) {
    if (!may) throw new RefusedError('NOT_ALLOWED', 'Only the owner, signed in in the browser, and the admin restore a backup')
    return found
  }
  // A copy of it made by the admin: as in copy-claim
  if (!may) {
    if (!found.live) throw new RefusedError('NOT_ALLOWED', `Only its owner (${found.owner}) can restore a deleted sandbox`)
    if (!takeCopyConsent(found.name)) {
      throw new RefusedError('CONSENT_REQUIRED', `Its owner (${found.owner}) has to allow this first`, `${userUrl()}/sandboxes/${encodeURIComponent(found.name)}/copy-consent`)
    }
  }
  if (found.live) recordCopy(found.name, { at: new Date().toISOString(), by: admin.sub, via: may ? 'own' : 'consent', what: 'a backup restored as a new sandbox' })
  return found
}
