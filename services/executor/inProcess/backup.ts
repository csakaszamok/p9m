import type { Actor } from '../../backup/access'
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
 * Who asks, from the caller alone. page: the owners' Backups page, open to a browser session only, where each has their
 * own sandboxes (the admin too); else the API's caller. Purgatorium itself asks for nothing here.
 */
async function actorOf(caller: Caller, page?: true): Promise<Actor> {
  const { RefusedError } = await import('../../backup/access')
  if (caller.role === 'system') throw new RefusedError('NOT_ALLOWED', 'Only a person asks for this')
  if (!page) return { kind: 'principal', p: caller }
  if (caller.via !== 'session') throw new RefusedError('NOT_ALLOWED', 'Only its owner can do this, signed in in the browser')
  return { kind: 'session', sub: caller.sub }
}

const config: Handler<'backup.config'> = async () => {
  const c = await settings()
  return c && (await import('../../backup/config')).publicConfig(c)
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
  if (caller.role !== 'admin') { const { RefusedError } = await import('../../backup/access'); throw new RefusedError('NOT_ALLOWED', 'Only the admin sees this') }
  return (await import('../../backup/view')).backupOverview(c)
}

const page: Handler<'backup.page'> = async caller => {
  const c = await needSettings()
  const actor = await actorOf(caller, true) as Actor & { kind: 'session' }
  return (await import('../../backup/view')).backupPage(actor, c)
}

const setSchedule: Handler<'backup.setSchedule'> = async (caller, { name, schedule, page: onPage }) => {
  const actor = await actorOf(caller, onPage)
  const { turnOff, turnOn } = await import('../../backup/requests')
  if (schedule) turnOn(actor, name, schedule)
  else turnOff(actor, name)
  return (await import('../../backup/state')).backupState(name)?.schedule ?? null
}

const run: Handler<'backup.run'> = async (caller, { name, page: onPage }) => {
  (await import('../../backup/requests')).askBackup(await actorOf(caller, onPage), name)
}

const restore: Handler<'backup.restore'> = async (caller, { of, entryId, way, page: onPage }) => {
  const name = (await import('../../backup/requests')).askRestore(await actorOf(caller, onPage), of, entryId, way)
  return { name }
}

export const backupOps = {
  'backup.config': config, 'backup.view': view, 'backup.brief': brief, 'backup.overview': overview, 'backup.page': page,
  'backup.setSchedule': setSchedule, 'backup.run': run, 'backup.restore': restore,
}
