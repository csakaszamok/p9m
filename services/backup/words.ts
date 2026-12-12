// The words of a sandbox's backups, for the owners' page (ui/backupsPage.ts) and the API (view.ts), so that both say the same
import type { Hold } from '../hold'
import { rawNameOf } from '../naming'
import { underWay } from './requests'
import { jobOf } from './run'
import { askedOf } from './scheduler'
import type { BackupEntry, BackupState, RestoreResult } from './state'

const HOUR = 3_600_000

/**
 * How the words below are put together: as HTML on the owners' page; as plain text in the API (view.ts), with times
 * as ISO, which the admin's panel shows in the browser's time zone. said: a message from restic or a hold, as the
 * reader may see it
 */
export interface Words { time(at: string | number): string; said(s: string): string; name(n: string): string; warning(inner: string): string }

// Texts of the forms; the admin's panel (ui/panel.js) has the same, and a test holds them together
export const TURN_ON_TEXT = 'At this time the sandbox stops, usually for a minute or two. What was only in memory is lost, and a container without a restart policy does not start again by itself. Its data goes, encrypted, to the storage the administrator set up.'
export const KEPT_TEXT = 'The backups it has are kept.'
export const AS_NEW_TEXT = 'It is left stopped. Once it is started, its apps may write to the same outside database, or send the same mail.'
export const NOT_BACKED_UP = "Not backed up: the server's folders mounted into it"
export const QEMU_NO_BACKUPS = 'Backups of qemu sandboxes are not available yet'
export const DAMAGED = 'Its backups cannot be told: what Purgatorium noted about them is damaged'
export { FOREIGN_TEXT } from './state'

export const shortName = (name: string) => rawNameOf(name) ?? name

const GB = 1024 ** 3
/** As the admin's panel says it (ui/panel.js, fmtBytes) */
export const bytesText = (b: number) => b >= GB ? `${(b / GB).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.round(b / 1024 ** 2)} MB`

/** A backup's data, and what it added to the storage. '' when restic did not say */
export function sizeText({ size, added }: Pick<BackupEntry, 'size' | 'added'>): string {
  return size === undefined ? '' : `${bytesText(size)}${added === undefined ? '' : `, ${bytesText(added)} new`}`
}

/** About what a sandbox's backups take in the storage (state.ts, storedOf): data they share with others counts where it was first uploaded */
export const storedText = (stored: number) => `about ${bytesText(stored)} in storage`

function lasted(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000)), min = Math.floor(s / 60)
  if (min >= 60) return `${Math.floor(min / 60)} h ${min % 60} min`
  return [min ? `${min} min` : '', s % 60 ? `${s % 60} s` : ''].filter(Boolean).join(' ')
}

/** held: for a restore that failed, with this backup of what it held before. '' for none */
export function entryNote(entry: BackupEntry, held: string | undefined, { time }: Pick<Words, 'time'>): string {
  return entry.id === held ? 'what it held before the restore that failed'
    : entry.safetyUntil ? `what it held before a restore, kept until ${time(entry.safetyUntil)}` : ''
}

export function lastText({ last, backups }: BackupState, { time, said, warning }: Words): string {
  if (!last) return 'None yet'
  const message = last.message ? said(last.message) : ''
  if (last.result === 'failed' || last.result === 'missed') return warning(`${last.result === 'failed' ? 'Failed' : 'Missed'}, ${time(last.at)}${message ? `: ${message}` : ''}`)
  if (last.result === 'nothing_new') return `${time(last.at)}: nothing new`
  // Its entry is from just before it was started again
  const made = backups[0], stopped = made && Math.abs(Date.parse(last.at) - Date.parse(made.at)) < HOUR ? made.stoppedMs : null
  return `${time(last.at)}${stopped === null ? '' : `, stopped for ${lasted(stopped)}`}${message ? warning(message) : ''}`
}

export function restoreText(r: RestoreResult, { time, said, name, warning }: Words): string {
  const message = r.message ? said(r.message) : '', as = r.as ? ` as ${name(r.as)}` : ''
  const of = r.backupAt ? `the backup of ${time(r.backupAt)}` : ''
  if (r.result === 'failed') return warning(`Restoring${of ? ` ${of}` : ''}${as} failed, ${time(r.at)}${message ? `: ${message}` : ''}`)
  return `${as ? `Restored${as}${of ? ` from ${of}` : ''}` : `Restored${of ? ` to ${of}` : ''}`}, ${time(r.at)}${message ? warning(message) : ''}`
}

/** Its last restore did not finish (restoreFailed). made: it was a new one, being made from a backup */
export function failedText(made: boolean, hold: Pick<Hold, 'failed'> | null, { said }: Pick<Words, 'said'>): string {
  const reason = hold?.failed ? `: ${said(hold.failed)}` : ''
  return made ? `It could not be made from a backup${reason}. It has to be deleted.`
    : `Its last restore did not finish${reason}. It stays stopped until one of its backups is restored.`
}

export const beingMadeText = (name: string, w: Pick<Words, 'name'>) => `Being restored as ${w.name(name)}`

/** What is being done with it; null: nothing. */
export function doing(name: string): string | null {
  const job = jobOf(name), asked = askedOf(name)
  if (job === 'restore') return 'Being restored'
  if (asked === 'restore') return 'Waiting for its turn to be restored'
  if (job === 'stopped') return 'Being backed up'
  if (job === 'ahead') return asked ? 'Being backed up: most of it is uploaded first, while it still runs' : 'Uploading for the next backup, while it runs'
  // Held for a backup that was cut off, until it is started again
  return asked ? 'Waiting for its turn to be backed up' : underWay(name) ? 'Being backed up' : null
}
