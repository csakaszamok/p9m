import { saveSettings, settingsView } from '../../../services/egress/actions'
import { SETTINGS_BODY_MAX, adminRoute, bodyOf } from '../../../services/egress/route'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: "Set the admin's limits for outgoing traffic (the admin, signed in in the web UI)",
  description: 'Body: all of {base, never, new_mode, owners_may_monitor}. A line that is not a host, *.name, address or range (a never line has no port): 400 naming it. The fixed never ranges stay whatever is sent. While the settings file is damaged this is the way to repair it. A new never list is given to every gateway; failed lists those that could not be told.',
  tags: ['settings'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET, and failed: [{ sandbox, error }] when a gateway could not be told' },
    400: { description: 'A line or value that is not valid (the error names it)' },
    401: { description: 'Unauthorized' },
    403: { description: "Not the admin's browser session" },
  },
}

export default audited('PUT egress/settings', async (req: Request): Promise<Response> =>
  adminRoute(req, async () => {
    const failed = await saveSettings(await bodyOf(req, SETTINGS_BODY_MAX))
    return Response.json({ ...settingsView(), ...(failed.length ? { failed } : {}) })
  }))
