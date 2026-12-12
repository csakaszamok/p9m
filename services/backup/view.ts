import type { Principal } from '../principal'
import { holdOf } from '../hold'
import { mountsOf } from '../hostMounts'
import { isRemoving } from '../removing'
import { isQemu, mayBackup, RefusedError, sandboxFor, type Actor } from './access'
import { hideRepository, type BackupConfig } from './config'
import { beingMade, restoreFailed, underWay } from './requests'
import { describe } from './schedule'
import { backupState, deletedSandboxes, storedOf, type BackupState, type RestoreResult } from './state'
import { lastUpkeep, storageSize, type UpkeepResult } from './upkeep'
import { DAMAGED, FOREIGN_TEXT, NOT_BACKED_UP, QEMU_NO_BACKUPS, beingMadeText, doing, entryNote, failedText, lastText, restoreText, shortName, type Words } from './words'

/**
 * What the API says about a sandbox's backups, in the words of the owners' page (words.ts): the short field of
 * the sandbox list and record, GET /sandboxes/:name/backups, and the admin's overview. Only the admin reads restic's
 * messages as they are: anyone else's are without where the storage is.
 */

/** The sandbox list's and record's backup field. last_success: the newest backup; problem: why it shows ⚠; note: why there are none, with no warning (qemu) */
export interface BackupBrief { enabled: boolean; last_success: string | null; problem: string | null; note: string | null }

const isoTime = (at: string | number) => { const d = new Date(at); return isNaN(d.getTime()) ? String(at) : d.toISOString() }

/** Plain text, times as ISO. A warning after other words is set off by a space; one on its own is trimmed */
function plainWords(said: (s: string) => string, warning = (inner: string) => ` ⚠ ${inner}`): Words {
  return { time: isoTime, said, name: shortName, warning }
}

export const saidFor = (p: Principal, config: Pick<BackupConfig, 'repository'>) =>
  (s: string) => p.role === 'admin' ? String(s) : hideRepository(String(s), config)

/** A restore that did not finish, or (while it is on) a failed or missed backup. */
function problemOf(name: string, state: BackupState | null, said: (s: string) => string): string | null {
  if (restoreFailed(name)) return failedText(!state, holdOf(name), { said })
  const result = state?.enabled ? state.last?.result : undefined
  return result === 'failed' || result === 'missed' ? lastText(state!, plainWords(said, inner => inner)) : null
}

/** One that cannot be read is a problem, never an error: the list goes on. */
export function backupBrief(name: string, said: (s: string) => string): BackupBrief {
  const note = isQemu(name) ? QEMU_NO_BACKUPS : null
  try {
    const state = backupState(name)
    return { enabled: state?.enabled === true, last_success: state?.backups[0]?.at ?? null, problem: problemOf(name, state, said), note }
  } catch {
    return { enabled: false, last_success: null, problem: DAMAGED, note }
  }
}

const restoreOf = (r: RestoreResult, w: Words) => ({
  at: r.at, result: r.result, ...(r.as ? { as: r.as } : {}), ...(r.backupAt ? { backup_at: r.backupAt } : {}),
  ...(r.message ? { message: w.said(r.message) } : {}), text: restoreText(r, w).trim(),
})

const NOTHING = { enable: false, disable: false, back_up_now: false, restore_in_place: false, restore_as_new: false }

/**
 * GET /sandboxes/:name/backups: the state, the schedule and the list, worded as on the owners' page; can: what the
 * caller may do with it now, as the page offers it. RefusedError (NOT_FOUND) when it is none of theirs.
 */
export function backupView(actor: Actor & { kind: 'principal' }, name: string, config: Pick<BackupConfig, 'repository'>) {
  const { owner } = sandboxFor(actor, name, 'see')
  const said = saidFor(actor.p, config), w = plainWords(said)
  const may = (a: Parameters<typeof mayBackup>[2]) => mayBackup(actor, owner, a, name)
  const empty = { enabled: false, schedule: null, last_success: null, problem: null, doing: null, being_made: [], warnings: [], notes: [], last: null, backups: [], stored: null, last_restore: null, restore_failed: false, can: NOTHING }
  if (isRemoving(name)) return { ...empty, doing: 'Being deleted' }
  let state: BackupState | null
  try { state = backupState(name) } catch { return { ...empty, problem: DAMAGED } }
  const hold = holdOf(name), failed = restoreFailed(name), free = underWay(name) === null
  // A new one, made from a backup: nothing can be done with it until that is over
  const making = !state && hold?.reason === 'restore'
  const warnings = failed ? [failedText(making, hold, w)] : []
  const foreign = !!state?.foreign
  const qemu = isQemu(name)
  const notes = [...qemu ? [QEMU_NO_BACKUPS] : [], ...!making && mountsOf(name).length ? [NOT_BACKED_UP] : [], ...foreign ? [FOREIGN_TEXT] : []]
  const restorable = !!state && free
  return {
    ...empty,
    enabled: state?.enabled === true,
    schedule: state ? { cron: state.schedule.cron, time_zone: state.schedule.timeZone, text: describe(state.schedule) } : null,
    last_success: state?.backups[0]?.at ?? null,
    problem: problemOf(name, state, said),
    doing: doing(name),
    being_made: state ? beingMade(state.backupId, actor.p.sub).map(n => beingMadeText(n, w)) : [],
    warnings, notes,
    last: state?.last ? { at: state.last.at, result: state.last.result, ...(state.last.message ? { message: said(state.last.message) } : {}), text: lastText(state, w).trim() } : null,
    // size: its data; added: what it added to the storage. Null: restic's list has not said (yet)
    backups: state?.backups.map(b => ({ id: b.id, at: b.at, stopped_ms: b.stoppedMs, ...(b.safetyUntil ? { safety_until: b.safetyUntil } : {}), size: b.size ?? null, added: b.added ?? null, note: entryNote(b, failed ? hold?.safety : undefined, w) || null })) ?? [],
    // About what its backups take in the storage: data they share with others counts where it was first uploaded
    stored: state ? storedOf(state.backups) : null,
    last_restore: state?.lastRestore ? restoreOf(state.lastRestore, w) : null,
    // Another restore in place makes no backup of what the failed one left
    restore_failed: failed,
    can: making ? NOTHING : {
      enable: !foreign && !qemu && may('enable'),
      disable: state?.enabled === true && may('disable'),
      back_up_now: !!state && !foreign && !qemu && free && !hold && may('now'),
      // Its first backup would be one of another server's sandbox: only one whose restore failed, which makes none
      restore_in_place: restorable && !qemu && (!foreign || failed) && may('restore_in_place'),
      // The admin may restore another's as a new sandbox with its owner's permission, as for copying
      restore_as_new: restorable && (may('restore_as_new') || actor.p.role === 'admin'),
    },
  }
}

/** A deleted sandbox whose backups are kept, for the admin's overview */
export interface DeletedBrief { name: string; owner: string; deleted_at: string; kept_until: string | null; backups: number; last_backup_at: string | null }

/** The whole storage's size as last measured (after an upkeep); never measured here */
export interface StorageBrief { size: number; measured_at: string }

/** The admin's overview: how the last upkeep went, the storage's size, and the deleted sandboxes whose backups are kept. */
export function backupOverview(config: Pick<BackupConfig, 'keepDeletedMs'>): { upkeep: UpkeepResult | null; storage: StorageBrief | null; deleted: DeletedBrief[]; problem: string | null } {
  let upkeep: UpkeepResult | null = null, storage: StorageBrief | null = null, deleted: DeletedBrief[] = [], problem: string | null = null
  try { upkeep = lastUpkeep() } catch (err) { problem = err instanceof Error ? err.message : String(err) }
  const measured = storageSize()
  if (measured) storage = { size: measured.size, measured_at: measured.at }
  try {
    deleted = deletedSandboxes().filter(d => d.backups.length > 0).map(d => {
      const until = Date.parse(d.deletedAt) + config.keepDeletedMs
      return { name: d.name, owner: d.owner, deleted_at: d.deletedAt, kept_until: isNaN(until) ? null : new Date(until).toISOString(), backups: d.backups.length, last_backup_at: d.backups[0]?.at ?? null }
    })
  } catch (err) { problem = err instanceof Error ? err.message : String(err) }
  return { upkeep, storage, deleted, problem }
}

const STATUS: Record<RefusedError['code'], number> = { OFF: 404, NOT_FOUND: 404, NO_BACKUP: 404, NOT_ALLOWED: 403, CONSENT_REQUIRED: 403, INVALID: 400, BUSY: 409 }

/** The API's answer to a refusal; anything else is logged (its message only) and a 500. */
export function refusedAnswer(err: unknown, route: string): Response {
  if (!(err instanceof RefusedError)) {
    console.error(`[backup] ${route}:`, err instanceof Error ? err.message : err)
    return Response.json({ error: 'That did not work: try again, or see the server log' }, { status: 500 })
  }
  // As copy-claim: the page the owner has to open
  if (err.code === 'CONSENT_REQUIRED') return Response.json({ error: 'consent_required', message: err.message, url: err.url }, { status: 403 })
  return Response.json({ error: err.message }, { status: STATUS[err.code] })
}
