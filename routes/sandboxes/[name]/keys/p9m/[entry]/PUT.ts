import { audited } from '../../../../../../services/audit/audited'
import { keysRoute, setServer } from '../../../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Give a sandbox the use of a sandbox on another p9m server (its owner, signed in in the web UI)',
  description: 'Body: {address: "https://p9m.example.com", token, certificate?}. token: an access token of that server, limited to one sandbox; any other is refused. certificate: a program\'s .pem, for a server that asks for client certificates. That server is asked whose token it is before it is kept. Kept in memory: a restart of p9m-keys forgets it. Only from a browser session of the owner: no token can, ADMIN_TOKEN included, and no admin for another.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'entry', in: 'path', required: true, description: 'Its name in the sandbox: http://keys.p9m/p9m/<entry>', schema: { type: 'string' } }],
  responses: {
    200: { description: 'As GET /sandboxes/:name/keys gives it, never with the token' },
    400: { description: 'Not a name, an https:// address, a p9m_ token or a certificate' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session of the sandbox\'s owner' },
    404: { description: 'Sandbox not found' },
    422: { description: 'The server was not reached, does not take the token, or the token is not limited to one sandbox' },
    503: { description: 'The service that holds the tokens does not answer' },
  },
}

export default audited('PUT sandboxes/[name]/keys/p9m/[entry]', async (req: Request): Promise<Response> => keysRoute(req, (w, p) => setServer(req, w, p)))
