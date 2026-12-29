import { requirePrincipal } from '../../services/principal'
import { executor } from '../../services/executor'
import { audited } from '../../services/audit/audited'

export const openapi = {
  // Beside the final delete, which is no agent's
  mcp: false,
  summary: "Your archived (deleted) sandboxes; for the admin everyone's",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: { 200: { description: '{ archives }: each with id, name, owner, archived_at, size (bytes), template, runtime, leftover (what was left of a half-deleted one), parts (its delete took two tries: another archive may have the rest), images (some are left in the registry under its name), images_until (when the server deletes these by itself, with REGISTRY_KEEP_DELETED), backups (how many are kept), deletes_at (when the server deletes it for good by itself, with ARCHIVE_KEEP)' }, 401: { description: 'Unauthorized' } },
}

export default audited('GET archives', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  return Response.json({ archives: await executor().call(p, 'archive.list', {}) }, { headers: { 'Cache-Control': 'no-store' } })
})
