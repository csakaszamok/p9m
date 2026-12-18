import { request } from '../../../../../services/egress/actions'
import { bodyOf, egressRoute } from '../../../../../services/egress/route'
import { audited } from '../../../../../services/audit/audited'
import { skipAuditEvent } from '../../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'request_sandbox_egress' },
  summary: 'Ask for an outgoing address for a sandbox, with a reason',
  description: "Asking does not open anything by itself: the request waits in the sandbox's list of refused addresses until its owner (or, for a private address, an admin) allows it in the web UI. Tell the user what you asked for and why. Body: {host, port?, reason}: a name, *.name, an IPv4 address or range; without a port 80 and 443; the reason is shown to the owner as plain text, cut at 200 characters. status: asked, or allowed (it is allowed already: try again).",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['host', 'reason'], properties: { host: { type: 'string', example: 'registry.example.org' }, port: { type: 'integer', example: 443 }, reason: { type: 'string', example: 'needed for npm install' } } } } },
  },
  responses: {
    201: { description: '{ status: "asked" | "allowed", message }' },
    400: { description: 'Not a host, address or range, or no reason' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's outgoing traffic is not filtered" },
    503: { description: 'The outgoing traffic settings are damaged: nothing can be changed until the admin saves them' },
    429: { description: 'Too many requests are open: wait for the owner to answer them' },
  },
}

export default audited('POST sandboxes/[name]/egress/requests', async (req: Request): Promise<Response> =>
  egressRoute(req, 'open', async (name, p) => {
    // A body that is not one asks nothing: no event (an agent may send it in a loop)
    const body = await bodyOf(req).catch(err => { skipAuditEvent(); throw err })
    // What is wrong with the settings only for the admin's browser session: a token may be a sandbox's agent's
    const out = request(name, body, p.via === 'session' && p.role === 'admin')
    if (out === 'limit') return Response.json({ error: 'Too many requests are open: wait for the owner to answer them' }, { status: 429 })
    return Response.json(out === 'allowed'
      ? { status: 'allowed', message: 'It is allowed already: try again.' }
      : { status: 'asked', message: "Asked: nothing is open yet; the sandbox's owner decides. Tell the user what you asked for and why." }, { status: 201 })
  }))
