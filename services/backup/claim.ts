import { recordCopy, takeCopyConsent } from '../executor/copies'
import { userUrl } from '../userHost'
import { unsureOwner } from '../sandboxPaths'
import { adminOf, findBackup, maySource, RefusedError, type Actor, type FoundBackup } from './access'

/**
 * The backup someone asks to restore, if they may: the one thing to call before restoreInPlace or restoreAsNew. It uses
 * up the owner's permission where the admin needs one, so it comes last of what is checked.
 */
export function claimRestore(actor: Actor, { backupId, entryId }: { backupId: string; entryId: string }, how: 'restore_in_place' | 'restore_as_new'): FoundBackup {
  const found = findBackup(backupId, entryId)
  // Someone else's is reported exactly like a missing one
  if (!found || !maySource(actor, found, 'see')) throw new RefusedError('NOT_FOUND', 'There is no such backup')
  if (how === 'restore_in_place' && !found.live) throw new RefusedError('NOT_ALLOWED', 'Its sandbox was deleted: this backup can be restored as a new sandbox')
  const may = maySource(actor, found, how), admin = adminOf(actor)
  if (how === 'restore_in_place' || !admin) {
    if (!may) throw new RefusedError('NOT_ALLOWED', 'Only the owner, signed in in the browser, and the admin restore a backup')
    return found
  }
  // A copy of it made by the admin: as in copy-claim
  if (!may) {
    if (!found.live && unsureOwner(found.owner)) throw new RefusedError('NOT_ALLOWED', `Whose this is cannot be told (${found.owner}): restore it on the server, with restore-backups.mjs and --owner (docs/upgrading.md)`)
    if (!found.live) throw new RefusedError('NOT_ALLOWED', `Only its owner (${found.owner}) can restore a deleted sandbox`)
    if (!takeCopyConsent(found.name)) {
      throw new RefusedError('CONSENT_REQUIRED', `Its owner (${found.owner}) has to allow this first`, `${userUrl()}/sandboxes/${encodeURIComponent(found.name)}/copy-consent`)
    }
  }
  if (found.live) recordCopy(found.name, { at: new Date().toISOString(), by: admin.sub, via: may ? 'own' : 'consent', what: 'a backup restored as a new sandbox' })
  return found
}
