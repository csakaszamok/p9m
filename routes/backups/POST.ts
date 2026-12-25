import { pageSession } from '../../services/ui/layout'
import { crossSite, noSandbox, noteCookie, shortName, signIn, type Note } from '../../services/ui/backupsPage'
import { RefusedError } from '../../services/backup/access'
import { describe, type Schedule } from '../../services/backup/schedule'
import { executor, systemCaller } from '../../services/executor'
import { sameOrigin, type Principal } from '../../services/principal'
import { throwSignIn } from '../../services/login/asCaller'
import { audited } from '../../services/audit/audited'
import { askRestore } from '../../services/restoreAsNew'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../services/audit/context'

/** The fields, with the most characters of each */
const FIELDS = { sandbox: 100, deleted: 100, do: 10, when: 10, time: 10, day: 10, cron: 100, tz: 100, entry: 100, how: 10, name: 200, old: 1 }
type Fields = Record<keyof typeof FIELDS, string>

const badForm = () => new RefusedError('INVALID', 'Something in the form was missing or wrong: try again')

/** Each once, as text; '' for one that is missing. */
async function fieldsOf(req: Request): Promise<Fields> {
  const form = await req.formData().catch(() => { throw badForm() })
  return Object.fromEntries(Object.entries(FIELDS).map(([name, most]) => {
    const [value = '', ...more] = form.getAll(name)
    if (more.length || typeof value !== 'string' || value.length > most) throw badForm()
    return [name, value]
  })) as Fields
}

function scheduleOf(f: Fields): Schedule {
  const timeZone = f.tz || 'UTC'
  if (f.when === 'cron') return { cron: f.cron, timeZone }
  if (f.when !== 'daily' && f.when !== 'weekly') throw badForm()
  const at = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(f.time)
  if (!at) throw new RefusedError('INVALID', 'Give a time, like 03:00')
  if (f.when === 'weekly' && !/^[0-6]$/.test(f.day)) throw new RefusedError('INVALID', 'Choose a day')
  return { cron: `${Number(at[2])} ${Number(at[1])} * * ${f.when === 'weekly' ? f.day : '*'}`, timeZone }
}

/** What was done; who did it is the caller, as on this page (own: true): their own sandboxes only, the admin's too. */
async function act(caller: Principal, f: Fields): Promise<string> {
  const ask = executor()
  if ((f.sandbox === '') === (f.deleted === '')) throw badForm()
  if (f.do === 'restore') {
    if (f.how !== 'new' && f.how !== 'in_place') throw badForm()
    // The server names a new one; old: the choice of a removed sandbox's own name, never a name typed
    if (f.how === 'new' && f.name !== '') throw new RefusedError('INVALID', 'No name can be given: the server names the new sandbox')
    if (f.old !== '' && !(f.old === '1' && f.how === 'new')) throw badForm()
    const { name } = await askRestore(caller, {
      of: f.sandbox ? { sandbox: f.sandbox } : { backupId: f.deleted }, entryId: f.entry, own: true,
      way: f.how === 'new' ? { how: 'restore_as_new', ...(f.old ? { underOldName: true as const } : {}) } : { how: 'restore_in_place', typed: f.name },
    })
    return f.how === 'new' ? `The new sandbox ${shortName(name)} will be made from the backup.` : `${shortName(name)} will be restored.`
  }
  const name = f.sandbox, short = shortName(name)
  if (!name) throw badForm()
  if (f.do === 'on') {
    const schedule = (await ask.call(caller, 'backup.setSchedule', { name, schedule: scheduleOf(f), own: true }))!
    return `${short}: backups are on. ${describe(schedule)} (${schedule.timeZone}).`
  }
  if (f.do === 'off') { await ask.call(caller, 'backup.setSchedule', { name, schedule: null, own: true }); return `${short}: backups are off. Those it has are kept.` }
  if (f.do === 'now') { await ask.call(caller, 'backup.run', { name, own: true }); return `${short} will be backed up now.` }
  throw badForm()
}

/** Only from the owner's browser session: a token (a coding agent) cannot do any of this. */
export default audited('POST backups', async (req: Request): Promise<Response> => {
  if (!await executor().call(systemCaller('backup'), 'backup.config', {})) return new Response('Not found', { status: 404 })
  const session = pageSession(req)
  if (!session) return signIn()
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  if (!sameOrigin(req)) return crossSite()
  let note: Note
  let whose = ''
  try {
    const f = await fieldsOf(req)
    addAuditDetail({ do: f.do, how: f.how || undefined, backup_id: f.entry || undefined })
    if (f.sandbox) setAuditTarget({ kind: 'sandbox', name: f.sandbox })
    whose = f.sandbox && `${shortName(f.sandbox)}: `
    note = { text: await act({ sub: session.sub, role: session.role, via: 'session' }, f), refused: false }
  } catch (err) {
    throwSignIn(err)
    if (!(err instanceof RefusedError)) console.error('[backup] POST /backups:', err instanceof Error ? err.message : err)
    else if (err.code === 'NOT_FOUND') return noSandbox()
    note = { text: whose + (err instanceof RefusedError ? `${err.message}.` : 'that did not work. Try again, or ask the administrator.'), refused: true }
  }
  // Always a redirect: whether it was refused shows only here
  addAuditDetail({ refused: note.refused })
  return new Response(null, { status: 303, headers: { location: '/backups', 'cache-control': 'no-store', 'set-cookie': noteCookie(session.sub, note) } })
})
