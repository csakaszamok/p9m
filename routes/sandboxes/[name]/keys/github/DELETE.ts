import { audited } from '../../../../../services/audit/audited'
import { keysRoute, removeGithub } from '../../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: "Forget a sandbox's GitHub token (its owner or the admin, signed in in the web UI)",
  description: 'The sandbox can use it no more, at once. At GitHub it still counts: delete it there too. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /sandboxes/:name/keys gives it' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
    503: { description: 'The service that holds the tokens does not answer' },
  },
}

export default audited('DELETE sandboxes/[name]/keys/github', async (req: Request): Promise<Response> => keysRoute(req, removeGithub))
