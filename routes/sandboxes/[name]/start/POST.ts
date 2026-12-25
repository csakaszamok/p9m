import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { sandboxService } from '../../../../services/sandbox'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'wake_sandbox' },
  summary: 'Start sandbox',
  description: 'Wakes an asleep or deep-sleeping sandbox. At the owner\'s limit (running sandboxes, slots, or a full server) it answers 409 with `reason` and the `running` sandboxes; `{"sleep": "<name>"}` puts one of them to sleep first.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { sleep: { type: 'string', example: 'p9m-shop' } } } } } },
  responses: {
    200: { description: 'Sandbox started' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'At the limit ({ error, reason, running }), or the sandbox to put to sleep is not one of the owner\'s running ones, or the sandbox is being backed up or restored' },
    423: { description: 'The sandbox is locked and asleep ({ error, reason: "locked" }): it is unlocked in Purgatorium, signed in' },
    503: { description: 'The image of its egress gateway is not on the server and could not be pulled ({ error, reason: "no_image" })' }
  }
}

export default audited('POST sandboxes/[name]/start', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p

  const name = new URL(req.url).pathname.split('/')[2]
  const body = await req.json().catch(() => ({})) as { sleep?: unknown }
  addAuditDetail({ sleep: body.sleep })
  try {
    await getOwnedSandbox(p, name)
    // The sandbox to put to sleep must be one the caller may act on too
    const sleep = typeof body.sleep === 'string' && body.sleep ? (await getOwnedSandbox(p, body.sleep)).name : undefined
    await sandboxService.startSandbox(p, name, sleep ? { sleep } : {})
    return Response.json({ status: 'started', name })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    const e = err as { code?: string; refusal?: { reason: string; limit: number; running: string[] } }
    if (e.code === 'LIMIT' && e.refusal) return Response.json({ error: msg, reason: e.refusal.reason, limit: e.refusal.limit, running: e.refusal.running }, { status: 409 })
    if (e.code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423 })
    if (e.code === 'BAD_SWAP' || e.code === 'HELD') return Response.json({ error: msg }, { status: 409 })
    if ((err as { code?: string }).code === 'NO_IMAGE') return Response.json({ error: msg, reason: 'no_image' }, { status: 503 })
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    return Response.json({ error: msg }, { status: 500 })
  }
})
