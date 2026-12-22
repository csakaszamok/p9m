import { provedOf } from '../../../../services/login/context'
import { requirePrincipal } from '../../../../services/principal'
import { appTicket } from '../../../../services/appAccess/ticketRoute'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'app_ticket' },
  summary: "A one-time URL that opens one of the sandbox's own non-public apps",
  description: "For an app labelled p9m.access: domain, invited or owner, which otherwise sends you to the browser sign-in. Body: { app: the app's address, e.g. https://shop-web.example.com/path }. Answers { url, expires_in: 60 }: the URL works once, for 60 seconds, and sets a cookie for that app's address that lasts 1 hour. Open it with a cookie file outside the project folder, never inside it (it opens the app as its owner for an hour and must not end up in a commit): `jar=$(mktemp); curl -sf -c \"$jar\" -L \"<url>\" >/dev/null`, then call the app with `curl -b \"$jar\" …`, and `rm -f \"$jar\"` when done (or open the URL in a browser). The app sees the sandbox's owner in X-P9m-User. Only the sandbox's owner may ask, for its own apps; a public app needs no ticket (404).",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['app'], properties: { app: { type: 'string', description: "The app's address (or its host)" } } } } },
  },
  responses: {
    200: { description: '{ url, expires_in }' },
    400: { description: 'No app address, or not one' },
    401: { description: 'Unauthorized' },
    404: { description: "Sandbox not found, not the caller's own, not an app of this sandbox, or a public app" },
  },
}

export default audited('POST sandboxes/[name]/app-ticket', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  const body = await req.json().catch(() => null) as { app?: unknown } | null
  addAuditDetail({ app: body?.app })
  const r = await appTicket(p, name, body?.app, provedOf(req)!.at)
  return Response.json(r.body, { status: r.status, headers: { 'Cache-Control': 'no-store' } })
})
