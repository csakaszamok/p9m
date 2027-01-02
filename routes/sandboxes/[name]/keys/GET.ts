import { audited } from '../../../../services/audit/audited'
import { sandboxKeysRoute, sandboxKeysView } from '../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: "Which of its owner's keys a sandbox may use (its owner or the admin, signed in in the web UI)",
  description: 'A secret is never in an answer. An admin sees only those it may use. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ available: yes | gateway | service | locked, keys: [as GET /keys gives them, with use: true | false in place of sandboxes], may: { set, remove } }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('GET sandboxes/[name]/keys', async (req: Request): Promise<Response> => sandboxKeysRoute(req, sandboxKeysView))
