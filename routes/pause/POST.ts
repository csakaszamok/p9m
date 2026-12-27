import { audited } from '../../services/audit/audited'
import { addAuditDetail } from '../../services/audit/context'
import { executor } from '../../services/executor'
import { byAdminScript } from '../../services/login/context'
import { requirePrincipal } from '../../services/principal'
import { withoutAnyProbe } from '../../services/wake'

export const openapi = {
  // For scripts/pause.mjs beside the server, not for an agent
  mcp: false,
  summary: 'Put every running sandbox to sleep before the whole server is stopped (only for the scripts beside it); its next start wakes the same ones',
  tags: ['server'],
  responses: {
    200: { description: '{ paused, failed }: the names of those that sleep now, and of those that could not be put to sleep' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only for the scripts that run beside the server' },
  },
}

export default audited('POST pause', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!byAdminScript()) return Response.json({ error: 'Only for the scripts that run beside the server' }, { status: 403 })
  // One call: a script's proof cannot be renewed. A session probe on its way would have Sablier start what was just stopped
  const done = await withoutAnyProbe(() => executor().call(p, 'sandboxes.pause', {}))
  addAuditDetail({ paused: done.paused.length, ...(done.failed.length ? { failed: done.failed.join(', ') } : {}) })
  return Response.json(done)
})
