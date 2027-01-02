import { audited } from '../../../services/audit/audited'
import { keysRoute, removeKey } from '../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Delete one of your keys: no sandbox uses it any more, at once (signed in in the web UI)',
  tags: ['keys'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /keys gives it' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'No such key of yours' },
    503: { description: 'The service that holds the keys does not answer' },
  },
}

export default audited('DELETE keys/[id]', async (req: Request): Promise<Response> => keysRoute(req, p => removeKey(req, p)))
