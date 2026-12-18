import { settingsView } from '../../../services/egress/actions'
import { adminRoute } from '../../../services/egress/route'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: "The admin's limits for outgoing traffic (the admin, signed in in the web UI)",
  description: 'base: allowed for every sandbox in block mode; never: what nobody can allow (the admin\'s own); fixed_never: the ranges always on it (the metadata range, the sandboxes\' and Purgatorium\'s networks); new_mode: the mode of a new sandbox; owners_may_monitor. problem: only when the settings file is damaged (what is shown is what is in force meanwhile: the settings read last, or nothing open at all) or the never list cannot be read.',
  tags: ['settings'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ base, never, fixed_never, new_mode, owners_may_monitor, problem? }' },
    401: { description: 'Unauthorized' },
    403: { description: "Not the admin's browser session" },
  },
}

export default audited('GET egress/settings', async (req: Request): Promise<Response> =>
  adminRoute(req, () => Response.json(settingsView())))
