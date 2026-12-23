import type { Actor } from '../../backup/access'
import { isAdmin } from '../../canAccess'
import type { Principal } from '../../principal'
import type { Handler } from '../ops'
import type { Caller } from '../types'

/** The settings, which the web never reads: null when backups are off */
async function settings() {
  return (await import('../../backup/config')).backupConfig()
}

/** RefusedError (OFF) when backups are off on the server */
async function needSettings() {
  const config = await settings()
  if (!config) { const { RefusedError } = await import('../../backup/access'); throw new RefusedError('OFF', 'Backups are off on this server') }
  return config
}

/**
 * Who asks, from the caller alone. own: the owners' Backups page, open to a browser session only, where each has their
 * own sandboxes (the admin too); else the API's caller. Purgatorium itself asks for nothing here.
 */
async function actorOf(caller: Caller, own?: true): Promise<Actor> {
  const { RefusedError } = await import('../../backup/access')
  if (caller.role === 'system') throw new RefusedError('NOT_ALLOWED', 'Only a person asks for this')
  if (!own) return { kind: 'principal', p: caller }
  if (caller.via !== 'session') throw new RefusedError('NOT_ALLOWED', 'Only its owner can do this, signed in in the browser')
  return { kind: 'session', sub: caller.sub }
}

const config: Handler<'backup.config'> = async () => {
  const c = await settings()
  return c && { keepDeletedMs: c.keepDeletedMs }
}

const view: Handler<'backup.view'> = async (caller, { name }) => {
  const c = await needSettings()
  const actor = await actorOf(caller) as Actor & { kind: 'principal' }
  return (await import('../../backup/view')).backupView(actor, name, c)
}

const brief: Handler<'backup.brief'> = async (caller, { name }) => {
  const c = await needSettings()
  const actor = await actorOf(caller) as Actor & { kind: 'principal' }
  const { backupBrief, saidFor } = await import('../../backup/view')
  return backupBrief(name, saidFor(actor.p, c))
}

const overview: Handler<'backup.overview'> = async caller => {
  const c = await needSettings()
  if (!isAdmin(caller)) { const { RefusedError } = await import('../../backup/access'); throw new RefusedError('NOT_ALLOWED', 'Only the admin sees this') }
  return (await import('../../backup/view')).backupOverview(c)
}

const page: Handler<'backup.page'> = async caller => {
  const c = await needSettings()
  const actor = await actorOf(caller, true) as Actor & { kind: 'session' }
  return (await import('../../backup/view')).backupPage(actor, c)
}

const setSchedule: Handler<'backup.setSchedule'> = async (caller, { name, schedule, own }) => {
  const actor = await actorOf(caller, own)
  const { turnOff, turnOn } = await import('../../backup/requests')
  if (schedule) turnOn(actor, name, schedule)
  else turnOff(actor, name)
  return (await import('../../backup/state')).backupState(name)?.schedule ?? null
}

const run: Handler<'backup.run'> = async (caller, { name, own }) => {
  (await import('../../backup/requests')).askBackup(await actorOf(caller, own), name)
}

const restore: Handler<'backup.restore'> = async (caller, { of, entryId, way, own }) =>
  (await import('../../backup/requests')).askRestore(await actorOf(caller, own), of, entryId, way, caller as Principal)

/** A restore as new's owner: whoever asked for it, a person (the web's follow-up comes as them: checks.ts) */
async function jobOwner(caller: Caller): Promise<string> {
  await actorOf(caller)
  return caller.sub
}
const strings = async (...v: unknown[]) => {
  if (v.some(x => typeof x !== 'string')) { const { RefusedError } = await import('../../backup/access'); throw new RefusedError('INVALID', 'Something was missing or wrong') }
}

const restoreJob: Handler<'backup.restoreJob'> = async (caller, { jobId }) => {
  await strings(jobId)
  return (await import('../../backup/restore')).restoreJobView(await jobOwner(caller), jobId)
}
const restoreCreated: Handler<'backup.restoreCreated'> = async (caller, { jobId, name, incarnation }) => {
  await strings(jobId, name, ...(incarnation === undefined ? [] : [incarnation]))
  ;(await import('../../backup/restore')).acceptCreated(await jobOwner(caller), { jobId, name, incarnation })
}
const restoreCommit: Handler<'backup.restoreCommit'> = async (caller, { jobId }) => {
  await strings(jobId)
  return (await import('../../backup/restore')).commitRestore(await jobOwner(caller), jobId)
}
const restoreAbandon: Handler<'backup.restoreAbandon'> = async (caller, { jobId, message }) => {
  await strings(jobId, message)
  ;(await import('../../backup/restore')).abandonRestore(await jobOwner(caller), jobId, message)
}

export const backupOps = {
  'backup.config': config, 'backup.view': view, 'backup.brief': brief, 'backup.overview': overview, 'backup.page': page,
  'backup.setSchedule': setSchedule, 'backup.run': run, 'backup.restore': restore,
  'backup.restoreJob': restoreJob, 'backup.restoreCreated': restoreCreated, 'backup.restoreCommit': restoreCommit, 'backup.restoreAbandon': restoreAbandon,
}
