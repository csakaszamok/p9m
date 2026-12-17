import { unlockSandbox } from '../../../../services/lockActions'
import { lockRoute } from '../../../../services/lockRoute'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Unlock a sandbox (the admin or its owner, signed in in the web UI)',
  description: 'It does not start it. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ name }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('DELETE sandboxes/[name]/lock', async (req: Request): Promise<Response> =>
  lockRoute(req, (name, p) => unlockSandbox(name, p.role)))
