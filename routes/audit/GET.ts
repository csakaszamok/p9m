import { requirePrincipal } from '../../services/principal'
import { auditDir, auditHead } from '../../services/audit/index'
import { AUDIT_PARAMETERS as P, MCP_LIMIT, filterText, parseFilter, parsePage, readAudit } from '../../services/audit/read'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, auditContext } from '../../services/audit/context'

export const openapi = {
  mcp: { name: 'read_audit_log' },
  summary: 'The audit log (admin): who did what and when, newest first, filtered and paged',
  description: 'Each event: seq, at, action, outcome (ok, denied, failed), status, channel (api, mcp, script, system), actor { sub, role, via, token_id, scope }, ip, target { kind, name, owner }, detail, prev, hash. Next page: before = next_before. The whole filtered set as a file: GET /audit/export.',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  parameters: [P.from, P.to, P.actor, P.action, P.target, P.owner, P.outcome, P.ip, P.match, P.views, P.before, P.limit],
  responses: {
    200: { description: '{ events, next_before: the next page\'s before, or null, head: { seq, hash } of the newest event written, or null }' },
    400: { description: 'A filter or paging value that is not one' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only the administrator' },
  },
}

export default audited('GET audit', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  const q = new URL(req.url).searchParams
  const filter = parseFilter(q)
  if ('error' in filter) return Response.json({ error: filter.error }, { status: 400 })
  const page = parsePage(q)
  if ('error' in page) return Response.json({ error: page.error }, { status: 400 })
  if (auditContext()?.channel === 'mcp') page.limit = Math.min(page.limit, MCP_LIMIT)
  addAuditDetail({ filter: filterText(filter) })
  try {
    const { events, next_before } = await readAudit(auditDir(), filter, page)
    return Response.json({ events, next_before, head: auditHead() }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[audit] log unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'The audit log is unreadable' }, { status: 500 })
  }
})
