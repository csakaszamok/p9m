import { requirePrincipal } from '../../../services/principal'
import { executor } from '../../../services/executor'
import { ExecutorError } from '../../../services/executor/errors'
import { rawNameOf } from '../../../services/naming'
import { forgetNamespace } from '../../../services/registryScans'
import { archivedAs } from '../../../services/sandboxPaths'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // An agent that deletes a sandbox by mistake must not be able to delete its archive too
  mcp: false,
  summary: 'Delete an archived sandbox for good (admin: anyone\'s), if you like with the images and backups that are left of it. Not with a personal access token',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: {
    name: { type: 'string', description: "The sandbox's name, to confirm" },
    images: { type: 'boolean', description: 'Also the images left in the registry under its name' },
    backups: { type: 'boolean', description: 'Also the backups kept from the same delete' },
  } } } } },
  responses: {
    200: { description: '{ deleted, images, backups }' }, 400: { description: 'Another name was given' }, 401: { description: 'Unauthorized' }, 403: { description: 'A personal access token' },
    404: { description: 'There is no such archive, or it is not yours' }, 409: { description: 'Not now: it is still being removed, its images may still be pushed to (6 minutes), or a sandbox is being made from its backups' },
  },
}

export default audited('DELETE archives/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot delete an archive: sign in in the browser' }, { status: 403 })
  let id = ''
  try { id = decodeURIComponent(new URL(req.url).pathname.split('/')[2] ?? '') } catch { /* none */ }
  const body = Object(await req.json().catch(() => null)) as { name?: unknown; images?: unknown; backups?: unknown }
  if (typeof body.name !== 'string' || [body.images, body.backups].some(v => v !== undefined && typeof v !== 'boolean')) {
    return Response.json({ error: "Give the sandbox's name to confirm; images and backups are true or false" }, { status: 400 })
  }
  const name = archivedAs(id)?.name
  if (name) setAuditTarget({ kind: 'sandbox', name })
  // Its images are gone: what was known of them too
  const forgetScans = (n: string) => { const raw = rawNameOf(n); if (raw) forgetNamespace(raw) }
  try {
    const d = await executor().call(p, 'archive.delete', { id, typed: body.name, ...(body.images ? { images: true } : {}), ...(body.backups ? { backups: true } : {}) })
    if (d.images) forgetScans(d.name)
    setAuditTarget({ kind: 'sandbox', name: d.name, owner: d.owner })
    addAuditDetail({ images: d.images, backups: d.backups, ...(d.size === null ? {} : { size: d.size }) })
    return Response.json({ deleted: id, images: d.images, backups: d.backups })
  } catch (err) {
    if (name && (err as { imagesGone?: unknown }).imagesGone === true) { forgetScans(name); addAuditDetail({ images: true }) }
    if (err instanceof ExecutorError && [400, 403, 404, 409].includes(err.status)) return Response.json({ error: err.message }, { status: err.status })
    throw err
  }
})
