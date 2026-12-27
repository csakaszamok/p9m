import { audited } from '../../services/audit/audited'
import { addAuditDetail } from '../../services/audit/context'
import { executor } from '../../services/executor'
import { ExecutorError } from '../../services/executor/errors'
import { byAdminScript } from '../../services/login/context'
import { requirePrincipal } from '../../services/principal'

export const openapi = {
  // For scripts/pause.mjs beside the server, not for an agent
  mcp: false,
  summary: 'Wake the sandboxes that a stop of the whole server put to sleep (only for the scripts beside it)',
  tags: ['server'],
  responses: {
    200: { description: '{ started, failed }: the names of those woken by this call, and of those that could not be; one that runs already is in neither' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only for the scripts that run beside the server' },
    409: { description: 'This start of the server is not through, and why' },
  },
}

export default audited('POST resume', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!byAdminScript()) return Response.json({ error: 'Only for the scripts that run beside the server' }, { status: 403 })
  try {
    const done = await executor().call(p, 'sandboxes.resume', {})
    addAuditDetail({ started: done.started.length, ...(done.failed.length ? { failed: done.failed.join(', ') } : {}) })
    return Response.json(done)
  } catch (err) {
    if (err instanceof ExecutorError && err.status === 409) return Response.json({ error: err.message }, { status: err.status })
    throw err
  }
})
