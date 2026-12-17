import { lockSandbox } from '../../../../services/lockActions'
import { lockRoute } from '../../../../services/lockRoute'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Lock a sandbox (the admin or its owner, signed in in the web UI)',
  description: 'Once it sleeps, nothing wakes it until it is unlocked; while it runs, all works as ever. Only from a browser session: no token can, ADMIN_TOKEN included. Its owner does it on GET /sandboxes/:name/lock-page.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ name, locked: { role, by, at } }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('POST sandboxes/[name]/lock', async (req: Request): Promise<Response> =>
  lockRoute(req, async (name, p) => lockSandbox(name, p.sub, p.role)))
