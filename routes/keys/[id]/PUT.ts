import { audited } from '../../../services/audit/audited'
import { keysRoute, setKey } from '../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Change one of your keys: its name, its sandboxes, or its secret (signed in in the web UI)',
  description: 'Body as POST /keys takes it. Without kind only the name and the sandboxes change. With it everything is given again; for github the token may be left out, and the one that is there stays.',
  tags: ['keys'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /keys gives it, never with the secret' },
    400: { description: 'Not a name, an address, a token or a sandbox of yours' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'No such key of yours' },
    422: { description: 'Not kept, with why' },
    503: { description: 'The service that holds the keys does not answer' },
  },
}

export default audited('PUT keys/[id]', async (req: Request): Promise<Response> => keysRoute(req, p => setKey(req, p)))
