import { requirePrincipal } from '../../../../services/principal'
import { auditDir } from '../../../../services/audit/index'
import { AUDIT_PARAMETERS as P, MCP_LIMIT, filterText, parseFilter, parsePage, readAudit, shownTo, unnamedFor } from '../../../../services/audit/read'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail, auditContext } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'get_sandbox_audit' },
  summary: "A sandbox's audit events, newest first: who did what to it (its owner: only the events of the time they owned the name)",
  description: "Not for a token limited to one sandbox. The admin sees every event of the name; a user the ones recorded while the sandbox was theirs, also after it was deleted, and other people's without their address; an admin's lock, unlock and outgoing rules (egress.*) as actor { role: admin } only. Filters and paging as GET /audit (from, to, actor, action, outcome, match, views, before, limit; ip: the admin only).",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  parameters: [
    P.from, P.to, P.actor,
    { ...P.action, description: 'An action (sandbox.start), or a prefix ending with a dot (sandbox.files.)' },
    P.outcome, { ...P.ip, description: 'The address the request came from (the admin only)' }, P.match, P.views, P.before, P.limit,
  ],
  responses: {
    200: { description: '{ events, next_before }' },
    400: { description: 'A filter or paging value that is not one' },
    401: { description: 'Unauthorized' },
    403: { description: 'A token limited to one sandbox, or a creator token' },
  },
}

const MAX_NAME = 200

export default audited('GET sandboxes/[name]/audit', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // requirePrincipal already refuses them (the route is on neither list); kept here so that adding it to one does not open it
  if (p.sandbox || p.creator) return Response.json({ error: 'Not for a token limited to sandboxes' }, { status: 403 })
  const url = new URL(req.url)
  let name: string
  try { name = decodeURIComponent(url.pathname.split('/')[2] ?? '') } catch { name = '' }
  if (!name || name.length > MAX_NAME) return Response.json({ error: 'Not a sandbox name' }, { status: 400 })
  const filter = parseFilter(url.searchParams)
  if ('error' in filter) return Response.json({ error: filter.error }, { status: 400 })
  const page = parsePage(url.searchParams)
  if ('error' in page) return Response.json({ error: page.error }, { status: 400 })
  if (auditContext()?.channel === 'mcp') page.limit = Math.min(page.limit, MCP_LIMIT)
  const admin = p.role === 'admin'
  // Other people's addresses are not shown to a user: nor can a user search by one
  if (!admin && filter.ip) return Response.json({ error: "ip: only the admin's filter" }, { status: 400 })
  addAuditDetail({ filter: filterText(filter) })

  // A user: only what was recorded while the name was theirs (target.owner then), whatever the query says
  const scoped = { ...filter, target: undefined, owner: admin ? filter.owner : undefined, scope: { kind: 'sandbox', name, ...(admin ? {} : { owner: p.sub }) } }
  try {
    const { events, next_before } = await readAudit(auditDir(), scoped, page)
    const me = p.sub.toLowerCase()
    const shown = admin ? events : events.map(e => {
      // An admin's lock and outgoing rules: only that an admin did it (shownTo)
      if (unnamedFor(e, me)) return shownTo(e, me)
      if (e.actor.sub.toLowerCase() === me || e.ip === undefined) return e
      const { ip: _ip, ...rest } = e
      return rest
    })
    return Response.json({ events: shown, next_before }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[audit] log unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'The audit log is unreadable' }, { status: 500 })
  }
})
