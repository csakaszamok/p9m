import { waitingForAdmin } from '../../../services/egress/actions'
import { adminRoute } from '../../../services/egress/route'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'What waits for an admin: the refused addresses of every sandbox that only an admin can allow',
  description: 'Private addresses, the host\'s own, and what was asked for on the never list; the newest first. refused: those of them that were refused by hand, the newest refusal first. The admin\'s browser session only.',
  tags: ['settings'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ waiting: the newest 1000 of { sandbox, owner, host, port?, count, first, last, needs, asked?, folded? }, more: whether there are others, refused: the newest 1000 of { sandbox, owner, host, port?, at, count, last?, needs, folded? }, refused_more }' },
    401: { description: 'Unauthorized' },
    403: { description: "Not the admin's browser session" },
  },
}

export default audited('GET egress/waiting', async (req: Request): Promise<Response> =>
  adminRoute(req, () => Response.json(waitingForAdmin())))
