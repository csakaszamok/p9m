import { audited } from '../../../../services/audit/audited'
import { keysRoute, keysView } from '../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Which tokens a sandbox may use without having them (its owner or the admin, signed in in the web UI)',
  description: 'The tokens themselves are never in an answer. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ available: yes | gateway | service, github: { repos: [{ repo, write }], since, last_used } | null, p9m: [{ entry, address, sandbox, certificate, since, last_used }], may: { set, remove } }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('GET sandboxes/[name]/keys', async (req: Request): Promise<Response> => keysRoute(req, keysView))
