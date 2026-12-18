import { allow } from '../../../../../services/egress/actions'
import { egressView } from '../../../../../services/egress/view'
import { bodyOf, egressRoute } from '../../../../../services/egress/route'
import { audited } from '../../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Allow outgoing addresses for a sandbox (its owner or the admin, signed in in the web UI)',
  description: 'Body: {entries: [{host, port?}], for?: "1h"}, at most 200 entries (500 in a sandbox). A host is a name, *.name, an IPv4 address or range; without a port 80 and 443. A private address, one of the host\'s, or a name on the never list: only an admin (403 "An admin must allow this", naming it). What the entries allow leaves the waiting list. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'The sandbox egress view, as GET gives it' },
    400: { description: 'An entry is not valid (the error names it), or too many' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session, or an admin must allow it' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's outgoing traffic is not filtered" },
    503: { description: 'The never list or the outgoing traffic settings cannot be read: nothing can be allowed now' },
  },
}

export default audited('POST sandboxes/[name]/egress/entries', async (req: Request): Promise<Response> =>
  egressRoute(req, 'session', async (name, p, runtime) => {
    await allow(name, p, await bodyOf(req))
    return Response.json(egressView(name, runtime, p))
  }))
