import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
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
    409: { description: 'The sandbox is being backed up or restored' },
    423: { description: 'The sandbox is locked and asleep ({ error, reason: "locked" }): it is unlocked in Purgatorium, signed in' },
    503: { description: 'The image of its egress gateway is not on the server and could not be pulled ({ error, reason: "no_image" })' }
  }
}

export default audited('POST sandboxes/[name]/restart', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p

  const name = new URL(req.url).pathname.split('/')[2]
  try {
    await getOwnedSandbox(p, name)
    await sandboxService.restartSandbox(p, name)
    return Response.json({ status: 'restarted', name })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if ((err as { code?: string }).code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423 })
    if ((err as { code?: string }).code === 'HELD') return Response.json({ error: msg }, { status: 409 })
    if ((err as { code?: string }).code === 'NO_IMAGE') return Response.json({ error: msg, reason: 'no_image' }, { status: 503 })
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    return Response.json({ error: msg }, { status: 500 })
  }
})
