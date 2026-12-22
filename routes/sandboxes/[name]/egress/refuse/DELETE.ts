import { unrefuse } from '../../../../../services/egress/actions'
import { egressView } from '../../../../../services/egress/view'
import { bodyOf, egressRoute } from '../../../../../services/egress/route'
import { audited } from '../../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: "Forget the refusal of an address of a sandbox (its owner or the admin, signed in in the web UI)",
  description: 'Body: {host, port?}. It leaves the refused list (refused in GET /sandboxes/:name/egress) and opens nothing: the next time the sandbox tries it, it waits again. One that is not refused (forgotten already): 200, nothing changes. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'The sandbox egress view, as GET gives it' },
    400: { description: 'Not a host, address or range' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's outgoing traffic is not filtered" },
    503: { description: 'The outgoing traffic settings are damaged: nothing can be changed until the admin saves them' },
  },
}

export default audited('DELETE sandboxes/[name]/egress/refuse', async (req: Request): Promise<Response> =>
  egressRoute(req, 'session', async (name, p, runtime) => {
    await unrefuse(name, await bodyOf(req), p)
    return Response.json(egressView(name, runtime, p))
  }))
