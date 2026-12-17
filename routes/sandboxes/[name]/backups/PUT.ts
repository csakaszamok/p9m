import { requirePrincipal } from '../../../../services/principal'
import { RefusedError, type Actor } from '../../../../services/backup/access'
import { backupConfig } from '../../../../services/backup/config'
import { turnOff, turnOn } from '../../../../services/backup/requests'
import { backupView, refusedAnswer } from '../../../../services/backup/view'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: false,
  summary: "Turn a sandbox's backups on or off, or change when (the admin, or its owner signed in in the web UI)",
  description: "enabled: false turns them off and keeps the backups it has. enabled: true needs cron (five fields) and time_zone (an IANA name, e.g. Europe/Budapest); from now on, not for a time that has passed. The admin turns on only its own sandboxes' (users turn on theirs on the Backups page), and turns off anyone's. A token cannot.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' }, cron: { type: 'string' }, time_zone: { type: 'string' } } } } } },
  responses: {
    200: { description: 'As GET /sandboxes/:name/backups' },
    400: { description: 'Not a valid schedule or body' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not for this caller' },
    404: { description: 'Sandbox not found, or backups are off on the server' },
    409: { description: 'It is being deleted, or made from a backup' },
  },
}

const MOST = 100
const invalid = (message: string) => new RefusedError('INVALID', message)
// An IANA name (Region/City, UTC): not an offset, which Intl takes too
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/

function text(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > MOST) throw invalid(`${field}: text of 1 to ${MOST} characters`)
  return v
}

export default audited('PUT sandboxes/[name]/backups', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // Off on the server: as if there were no such route
  const config = backupConfig()
  if (!config) return Response.json({ error: 'Not found' }, { status: 404 })
  const name = new URL(req.url).pathname.split('/')[2]
  const actor: Actor & { kind: 'principal' } = { kind: 'principal', p }
  try {
    const body: unknown = await req.json().catch(() => null)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid('Send a JSON object: { enabled, cron, time_zone }')
    const { enabled, cron, time_zone } = body as Record<string, unknown>
    addAuditDetail({ enabled, cron, time_zone })
    if (typeof enabled !== 'boolean') throw invalid('enabled: true or false')
    if (enabled) {
      const timeZone = text(time_zone, 'time_zone')
      const schedule = { cron: text(cron, 'cron'), timeZone }
      if (!ZONE.test(timeZone)) throw invalid(`Unknown time zone: ${timeZone}`)
      turnOn(actor, name, schedule)
    } else turnOff(actor, name)
    return Response.json(backupView(actor, name, config))
  } catch (err) { return refusedAnswer(err, 'PUT /sandboxes/:name/backups') }
})
