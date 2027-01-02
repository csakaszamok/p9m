import { audited } from '../../../../../services/audit/audited'
import { sandboxKeysRoute, useKey } from '../../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Let a sandbox use one of its owner\'s keys, or not any more (signed in in the web UI)',
  description: 'Body: {use: true | false}. Its owner does both; an admin takes away only.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /sandboxes/:name/keys gives it' },
    400: { description: 'use is missing' },
    401: { description: 'Unauthorized' },
    403: { description: "Not from a browser session of the sandbox's owner" },
    404: { description: 'No such sandbox or key' },
    503: { description: 'The service that holds the keys does not answer' },
  },
}

export default audited('PUT sandboxes/[name]/keys/[id]', async (req: Request): Promise<Response> => sandboxKeysRoute(req, (w, p) => useKey(req, w, p)))
