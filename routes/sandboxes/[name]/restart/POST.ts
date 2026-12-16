import { requirePrincipal } from '../../../../services/principal'
import { getOwnedSandbox } from '../../../../services/access'
import { sandboxService } from '../../../../services/sandbox'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'restart_sandbox' },
  summary: 'Restart sandbox',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'Sandbox restarted' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'The sandbox is being backed up or restored' }
  }
}

export default audited('POST sandboxes/[name]/restart', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p

  const name = new URL(req.url).pathname.split('/')[2]
  try {
    await getOwnedSandbox(p, name)
    await sandboxService.restartSandbox(name)
    return Response.json({ status: 'restarted', name })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'error'
    if ((err as { code?: string }).code === 'HELD') return Response.json({ error: msg }, { status: 409 })
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    return Response.json({ error: msg }, { status: 500 })
  }
})
