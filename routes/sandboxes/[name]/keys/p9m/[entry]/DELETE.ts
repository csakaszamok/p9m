import { audited } from '../../../../../../services/audit/audited'
import { keysRoute, removeServer } from '../../../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: "Forget a sandbox's token for another p9m server (its owner or the admin, signed in in the web UI)",
  description: 'The sandbox can use it no more, at once. On that server it still counts: revoke it there too. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'entry', in: 'path', required: true, description: 'Its name in the sandbox: http://keys.p9m/p9m/<entry>', schema: { type: 'string' } }],
  responses: {
    200: { description: 'As GET /sandboxes/:name/keys gives it, never with the token' },
    400: { description: 'Not a name, an https:// address, a p9m_ token or a certificate' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
    503: { description: 'The service that holds the tokens does not answer' },
  },
}

export default audited('DELETE sandboxes/[name]/keys/p9m/[entry]', async (req: Request): Promise<Response> => keysRoute(req, (w, p) => removeServer(req, w, p)))
