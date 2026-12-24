import { remove } from '../../../../../services/egress/actions'
import { egressView } from '../../../../../services/egress/view'
import { bodyOf, egressRoute } from '../../../../../services/egress/route'
import { audited } from '../../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: "Remove an allowed address of a sandbox (its owner or the admin, signed in in the web UI)",
  description: "Body: {host, port?}, or {host, ping: true} for a ping entry. An admin's entry only an admin removes (every ping entry is an admin's). Connections open stay open. No such entry (removed already): 200, nothing changes. Only from a browser session: no token can, ADMIN_TOKEN included.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'The sandbox egress view, as GET gives it' },
    400: { description: 'Not a host, address or range' },
    401: { description: 'Unauthorized' },
    403: { description: "Not from a browser session, or an admin's entry" },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's outgoing traffic is not filtered" },
    503: { description: 'The outgoing traffic settings are damaged: nothing can be changed until the admin saves them' },
  },
}

export default audited('DELETE sandboxes/[name]/egress/entries', async (req: Request): Promise<Response> =>
  egressRoute(req, 'session', async (name, p, runtime) => {
    await remove(name, p, await bodyOf(req))
    return Response.json(egressView(name, runtime, p))
  }))
