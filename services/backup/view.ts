import { isAdmin } from '../canAccess'
import type { Principal } from '../principal'
import { holdOf, type Hold } from '../hold'
import { mountsOf } from '../hostMounts'
import { isRemoving } from '../removing'
import { deletedFor, isQemu, mayBackup, sandboxesFor, sandboxFor, type Actor } from './access'
import { hideRepository, type BackupConfig } from './config'
import { beingMade, nameInUse, restoreFailed, underWay } from './requests'
import { jobOf } from './run'
import { askedOf } from './scheduler'
import { describe } from './schedule'
import { backupState, deletedSandboxes, storedOf, type BackupEntry, type BackupState, type RestoreResult } from './state'
import { lastUpkeep, storageSize, type UpkeepResult } from './upkeep'
import { DAMAGED, FOREIGN_TEXT, NOT_BACKED_UP, QEMU_NO_BACKUPS, beingMadeText, entryNote, failedText, lastText, restoreText, shortName, type Words } from './words'

/**
 * What the API says about a sandbox's backups, in the words of the owners' page (words.ts): the short field of
 * the sandbox list and record, GET /sandboxes/:name/backups, and the admin's overview. Only the admin reads restic's
 * messages as they are: anyone else's are without where the storage is. Here too what the owners' page shows
 * (backupPage), which words it on the web's side.
 */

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

/** The sandbox list's and record's backup field. last_success: the newest backup; problem: why it shows ⚠; note: why there are none, with no warning (qemu) */
export interface BackupBrief { enabled: boolean; last_success: string | null; problem: string | null; note: string | null }

const isoTime = (at: string | number) => { const d = new Date(at); return isNaN(d.getTime()) ? String(at) : d.toISOString() }

/** Plain text, times as ISO. A warning after other words is set off by a space; one on its own is trimmed */
function plainWords(said: (s: string) => string, warning = (inner: string) => ` ⚠ ${inner}`): Words {
  return { time: isoTime, said, name: shortName, warning }
}

export const saidFor = (p: Principal, config: Pick<BackupConfig, 'repository'>) =>
  (s: string) => isAdmin(p) ? String(s) : hideRepository(String(s), config)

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
      restore_as_new: restorable && (may('restore_as_new') || isAdmin(actor.p)),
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

/** A sandbox of the owners' page: being deleted, qemu (nothing to do), what it noted is damaged, or its backups */
export type PageSandbox = { name: string; owner: string } & (
  | { removing: true }
  | { qemu: true }
  | { damaged: true }
  | {
    doing: string | null
    state: BackupState | null
    hold: Pick<Hold, 'reason' | 'failed' | 'safety'> | null
    /** Its last restore did not finish */
    failed: boolean
    /** Nothing is being done with it, nor waits */
    free: boolean
    /** Server folders are mounted into it (not backed up) */
    mounts: boolean
    /** New sandboxes being made from its backups for its owner */
    beingMade: string[]
  })

/** A deleted sandbox with backups left, which no sandbox here has taken over */
export interface PageDeleted { backupId: string; name: string; owner: string; deletedAt: string; backups: BackupEntry[]; lastRestore?: RestoreResult; beingMade: string[]; nameFree: boolean }

/** deleted: null when they cannot be told */
export interface BackupPage { sandboxes: PageSandbox[]; deleted: PageDeleted[] | null }

const hidden = <T extends { message?: string }>(r: T | undefined, said: (s: string) => string): T | undefined =>
  r?.message ? { ...r, message: said(r.message) } : r

/** One sandbox; damaged when anything of it cannot be told: the others are shown all the same. */
function pagePart(name: string, owner: string, said: (s: string) => string): PageSandbox {
  try { return partOf(name, owner, said) } catch (err) {
    console.error(`[backup] ${name} on the Backups page:`, err instanceof Error ? err.message : err)
    return { name, owner, damaged: true }
  }
}

function partOf(name: string, owner: string, said: (s: string) => string): PageSandbox {
  if (isRemoving(name)) return { name, owner, removing: true }
  const state = backupState(name)
  if (isQemu(name)) return { name, owner, qemu: true }
  const h = holdOf(name)
  return {
    name, owner, doing: doing(name),
    state: state && { ...state, last: hidden(state.last, said), lastRestore: hidden(state.lastRestore, said) },
    hold: h && { reason: h.reason, ...(h.failed ? { failed: said(h.failed) } : {}), ...(h.safety ? { safety: h.safety } : {}) },
    failed: restoreFailed(name), free: underWay(name) === null, mounts: mountsOf(name).length > 0,
    beingMade: state ? beingMade(state.backupId, owner) : [],
  }
}

/**
 * The owners' Backups page, for someone signed in there: their sandboxes by name, and their deleted ones with backups
 * left. Every message as an owner may read it, also the admin's own (hideRepository).
 */
export function backupPage(actor: Actor & { kind: 'session' }, config: Pick<BackupConfig, 'repository'>): BackupPage {
  const said = (s: string) => hideRepository(String(s), config)
  const live = sandboxesFor(actor).sort((a, b) => a.name < b.name ? -1 : 1)
  const ids = new Set(live.map(({ name }) => { try { return backupState(name)?.backupId } catch { return undefined } }))
  let deleted: PageDeleted[] | null
  try {
    deleted = deletedFor(actor).filter(d => !ids.has(d.backupId)).map(d => ({
      backupId: d.backupId, name: d.name, owner: d.owner, deletedAt: d.deletedAt, backups: d.backups,
      ...(d.lastRestore ? { lastRestore: hidden(d.lastRestore, said) } : {}), beingMade: beingMade(d.backupId, d.owner), nameFree: !nameInUse(d.name),
    }))
  } catch (err) {
    console.error('[backup] the Backups page:', err instanceof Error ? err.message : err)
    deleted = null
  }
  return { sandboxes: live.map(e => pagePart(e.name, e.owner, said)), deleted }
}
