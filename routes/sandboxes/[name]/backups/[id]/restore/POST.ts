import { requirePrincipal } from '../../../../../../services/principal'
import { RefusedError } from '../../../../../../services/backup/access'
import { refusedAnswer } from '../../../../../../services/backup/answer'
import type { RestoreWay } from '../../../../../../services/backup/requests'
import { askRestore } from '../../../../../../services/restoreAsNew'
import { executor } from '../../../../../../services/executor'
import { audited } from '../../../../../../services/audit/audited'
import { addAuditDetail } from '../../../../../../services/audit/context'

export const openapi = {
  mcp: false,
  summary: "Restore one of a sandbox's backups, in place or as a new sandbox (the admin, or its owner signed in in the web UI)",
  description: "{ in_place: true, confirm? }: the sandbox goes back to that backup; what it holds now is backed up first. confirm: its name as someone typed it, checked when given. { as_new: true }: a new sandbox, left stopped, which the server names (the answer has the name; none can be given); the admin's own at once, a user's with its owner's permission (as for copying). A token cannot.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { in_place: { type: 'boolean' }, confirm: { type: 'string' }, as_new: { type: 'boolean' } } } } } },
  responses: {
    202: { description: '{ name }: the sandbox restored, or the new one; it waits for its turn' },
    400: { description: 'Not a valid body (a name for the new one among others), or the name typed to confirm is not its own' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not for this caller; or { error: "consent_required", message, url }: the page its owner has to open' },
    404: { description: 'Sandbox or backup not found, or backups are off on the server' },
    409: { description: 'It is being backed up, restored or deleted' },
  },
}

const invalid = () => new RefusedError('INVALID', 'Send { "in_place": true } or { "as_new": true }')
const named = () => new RefusedError('INVALID', 'no name can be given: the server names the new sandbox, so send { "as_new": true }; the answer has its name')

function wayOf(body: unknown): RestoreWay {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid()
  // Refused, not ignored: a script would go on with the name it sent
  if ('as' in body || 'name' in body) throw named()
  const { in_place, as_new, confirm } = body as Record<string, unknown>
  if (in_place === true && as_new === undefined) {
    if (confirm !== undefined && (typeof confirm !== 'string' || confirm.length > 200)) throw invalid()
    return { how: 'restore_in_place', typed: confirm ?? null }
  }
  // A removed sandbox's backup is not reached here (this is a sandbox that is there): its old name is offered on /backups
  if (in_place === undefined && as_new === true) return { how: 'restore_as_new' }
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
    addAuditDetail({ how: way.how })
    const { name: made } = await askRestore(p, { of: { sandbox: name }, entryId: id, way })
    // The sandbox a restore as new makes: data goes into it
    if (way.how === 'restore_as_new') addAuditDetail({ as: made })
    return Response.json({ name: made }, { status: 202 })
  } catch (err) { return refusedAnswer(err, 'POST /sandboxes/:name/backups/:id/restore') }
})
