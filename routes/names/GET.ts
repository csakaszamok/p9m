import { requirePrincipal } from '../../services/principal'
import { isAdmin } from '../../services/canAccess'
import { executor } from '../../services/executor'
import { audited } from '../../services/audit/audited'

export const openapi = {
  // Whose sandboxes there were is the admin's to look at, not an agent's
  mcp: false,
  summary: "The names of removed sandboxes, which stay their owners' (admin)",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: { 200: { description: '{ names }: each with name, owner (null: not known), removed_at, images (whether the registry has something under it), images_until (when the server deletes that by itself)' }, 401: { description: 'Unauthorized' }, 403: { description: 'Only the administrator' } },
}

export default audited('GET names', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!isAdmin(p)) return Response.json({ error: 'Only the administrator' }, { status: 403 })
  return Response.json({ names: await executor().call(p, 'names.removed', {}) }, { headers: { 'Cache-Control': 'no-store' } })
})
