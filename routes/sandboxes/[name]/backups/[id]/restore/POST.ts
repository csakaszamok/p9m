import { requirePrincipal } from '../../../../../../services/principal'
import { RefusedError } from '../../../../../../services/backup/access'
import { refusedAnswer } from '../../../../../../services/backup/answer'
import type { RestoreWay } from '../../../../../../services/backup/requests'
import { askRestore } from '../../../../../../services/restoreAsNew'
import { executor } from '../../../../../../services/executor'
import { audited } from '../../../../../../services/audit/audited'
import { addAuditDetail } from '../../../../../../services/audit/context'
import { RAW_NAME, sandboxName } from '../../../../../../services/naming'

export const openapi = {
  mcp: false,
  summary: "Restore one of a sandbox's backups, in place or as a new sandbox (the admin, or its owner signed in in the web UI)",
  description: "{ in_place: true, confirm? }: the sandbox goes back to that backup; what it holds now is backed up first. confirm: its name as someone typed it, checked when given. { as: \"<new name>\" }: a new sandbox, left stopped; the admin's own at once, a user's with its owner's permission (as for copying). A token cannot.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { in_place: { type: 'boolean' }, confirm: { type: 'string' }, as: { type: 'string' } } } } } },
  responses: {
    202: { description: '{ name }: the sandbox restored, or the new one; it waits for its turn' },
    400: { description: 'Not a valid body or name, or the name typed is not its own' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not for this caller; or { error: "consent_required", message, url }: the page its owner has to open' },
    404: { description: 'Sandbox or backup not found, or backups are off on the server' },
    409: { description: 'It is being backed up, restored or deleted' },
  },
}

const invalid = () => new RefusedError('INVALID', 'Send { "in_place": true } or { "as": "<new name>" }')

function wayOf(body: unknown): RestoreWay {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid()
  const { in_place, as, confirm } = body as Record<string, unknown>
  if (in_place === true && as === undefined) {
    if (confirm !== undefined && (typeof confirm !== 'string' || confirm.length > 200)) throw invalid()
    return { how: 'restore_in_place', typed: confirm ?? null }
  }
  if (in_place === undefined && typeof as === 'string' && as.length <= 200) return { how: 'restore_as_new', name: as }
  throw invalid()
}

export default audited('POST sandboxes/[name]/backups/[id]/restore', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!await executor().call(p, 'backup.config', {})) return Response.json({ error: 'Not found' }, { status: 404 })
  const [, , name, , id] = new URL(req.url).pathname.split('/')
  addAuditDetail({ backup_id: id })
  try {
    const way = wayOf(await req.json().catch(() => null))
    // The sandbox a restore as new makes (data goes into it): the name asked for when it has a valid shape, then the one made
    const asked = way.how === 'restore_as_new' && RAW_NAME.test(way.name.trim()) ? sandboxName(way.name.trim()) : undefined
    addAuditDetail({ how: way.how, as: asked })
    const { name: made } = await askRestore(p, { of: { sandbox: name }, entryId: id, way })
    if (way.how === 'restore_as_new') addAuditDetail({ as: made })
    return Response.json({ name: made }, { status: 202 })
  } catch (err) { return refusedAnswer(err, 'POST /sandboxes/:name/backups/:id/restore') }
})
