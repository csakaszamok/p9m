import { requirePrincipal } from '../../../services/principal'
import { isAdmin } from '../../../services/canAccess'
import { executor } from '../../../services/executor'
import { ExecutorError } from '../../../services/executor/errors'
import { RAW_NAME, sandboxName } from '../../../services/naming'
import { forgetNamespace } from '../../../services/registryScans'
import { audited } from '../../../services/audit/audited'
import { setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // It deletes someone's images for good: the admin's own decision
  mcp: false,
  summary: "Free a removed sandbox's name (admin): its images are deleted from the registry, then anybody may use the name",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ freed }' }, 401: { description: 'Unauthorized' }, 403: { description: 'Only the administrator' }, 404: { description: 'No removed sandbox had this name' },
    409: { description: 'There is a sandbox of this name, or it was removed less than 6 minutes ago' },
  },
}

export default audited('DELETE names/[name]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!isAdmin(p)) return Response.json({ error: 'Only the administrator' }, { status: 403 })
  let raw = ''
  try { raw = decodeURIComponent(new URL(req.url).pathname.split('/')[2] ?? '') } catch { /* no name */ }
  if (!RAW_NAME.test(raw)) return Response.json({ error: 'no removed sandbox had this name' }, { status: 404 })
  setAuditTarget({ kind: 'sandbox', name: sandboxName(raw) })
  try {
    // The name is given up last: what fails before leaves it its owner's, and all of it can be done again
    await executor().call(p, 'names.clear', { raw })
    forgetNamespace(raw)
    await executor().call(p, 'names.forget', { raw })
  } catch (err) {
    if (err instanceof ExecutorError && [404, 409].includes(err.status)) return Response.json({ error: err.message }, { status: err.status })
    throw err
  }
  return Response.json({ freed: raw })
})
