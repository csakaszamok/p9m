import { audited } from '../../services/audit/audited'
import { keysRoute, keysView } from '../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Your keys: tokens and passwords your sandboxes may use (signed in in the web UI)',
  description: 'A secret is never in an answer. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['keys'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ available: yes | service | locked, keys: [{ id, name, kind: github | p9m | web | plain, since, last_used, sandboxes, repos?, address?, sandbox?, certificate?, auth? }] }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
  },
}

export default audited('GET keys', async (req: Request): Promise<Response> => keysRoute(req, keysView))
