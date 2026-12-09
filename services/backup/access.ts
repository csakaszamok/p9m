import { canAccess } from '../access'
import { isAdminOwner } from '../allowlist'
import { recordCopy, takeCopyConsent } from '../copyConsent'
import type { Principal } from '../principal'
import { listSandboxDirs } from '../sandboxPaths'
import { userUrl } from '../userHost'
import { backupState, deletedSandboxes, type BackupEntry } from './state'

/** Who may do what with a sandbox's backups, and whose a backup is. */

export type BackupAction = 'see' | 'enable' | 'disable' | 'now' | 'restore_in_place' | 'restore_as_new'
/** session: someone signed in on the users' Backups page; principal: a caller of the API (the admin, or a token) */
export type Actor = { kind: 'session'; sub: string } | { kind: 'principal'; p: Principal }

/** The admin, if that is who it is. */
const adminOf = (actor: Actor): Principal | null => actor.kind === 'principal' && actor.p.role === 'admin' && actor.p.via !== 'token' ? actor.p : null

/**
 * Whether someone may do this with the backups of that owner's sandbox. sandbox: its name, without which a token limited
 * to one sandbox may nothing. A restore needs claimRestore, also for the admin and another's with their permission.
 */
export function mayBackup(actor: Actor, owner: string, action: BackupAction, sandbox?: string): boolean {
  if (actor.kind === 'session') return actor.sub === owner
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

/** url: where the owner gives the permission that is missing */
export class RestoreRefusedError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'NOT_ALLOWED' | 'CONSENT_REQUIRED', message: string, readonly url?: string) { super(message) }
}

/**
 * The backup someone asks to restore, if they may: the one thing to call before restoreInPlace or restoreAsNew. It uses
 * up the owner's permission where the admin needs one, so it comes last of what is checked.
 */
export function claimRestore(actor: Actor, { backupId, entryId }: { backupId: string; entryId: string }, how: 'restore_in_place' | 'restore_as_new'): FoundBackup {
  const found = findBackup(backupId, entryId)
  // Someone else's is reported exactly like a missing one
  if (!found || !mayBackup(actor, found.owner, 'see', found.live ? found.name : undefined)) throw new RestoreRefusedError('NOT_FOUND', 'There is no such backup')
  if (how === 'restore_in_place' && !found.live) throw new RestoreRefusedError('NOT_ALLOWED', 'Its sandbox was deleted: this backup can be restored as a new sandbox')
  const may = mayBackup(actor, found.owner, how), admin = adminOf(actor)
  if (how === 'restore_in_place' || !admin) {
    if (!may) throw new RestoreRefusedError('NOT_ALLOWED', 'Only the owner, signed in in the browser, and the admin restore a backup')
    return found
  }
  // A copy of it made by the admin: as in copy-claim
  if (!may) {
    if (!found.live) throw new RestoreRefusedError('NOT_ALLOWED', `Only its owner (${found.owner}) can restore a deleted sandbox`)
    if (!takeCopyConsent(found.name)) {
      throw new RestoreRefusedError('CONSENT_REQUIRED', `Its owner (${found.owner}) has to allow this first`, `${userUrl()}/sandboxes/${encodeURIComponent(found.name)}/copy-consent`)
    }
  }
  if (found.live) recordCopy(found.name, { at: new Date().toISOString(), by: admin.sub, via: may ? 'own' : 'consent', what: 'a backup restored as a new sandbox' })
  return found
}
