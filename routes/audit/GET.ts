import { requirePrincipal } from '../../services/principal'
import { auditDir, auditHead } from '../../services/audit/index'
import { filterText, parseFilter, parsePage, readAudit } from '../../services/audit/read'
import { audited } from '../../services/audit/audited'
import { addAuditDetail } from '../../services/audit/context'

export const openapi = {
  mcp: { name: 'read_audit_log' },
  summary: 'The audit log (admin): who did what and when, newest first, filtered and paged',
  description: 'Each event: seq, at, action, outcome (ok, denied, failed), status, channel (api, mcp, script, system), actor { sub, role, via, token_id, scope }, ip, target { kind, name, owner }, detail, prev, hash. Next page: before = next_before. The whole filtered set as a file: GET /audit/export.',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'from', in: 'query', description: 'From this ISO time or date (UTC)', schema: { type: 'string' } },
    { name: 'to', in: 'query', description: 'Up to this ISO time, or the end of this date (UTC)', schema: { type: 'string' } },
    { name: 'actor', in: 'query', description: 'Who: an e-mail, admin, system or anonymous', schema: { type: 'string' } },
    { name: 'action', in: 'query', description: 'An action (token.create), or a prefix ending with a dot (token.)', schema: { type: 'string' } },
    { name: 'target', in: 'query', description: "The target's name, e.g. a sandbox's full name", schema: { type: 'string' } },
    { name: 'owner', in: 'query', description: "The target's owner when the event was recorded", schema: { type: 'string' } },
    { name: 'outcome', in: 'query', description: 'ok, denied or failed', schema: { type: 'string' } },
    { name: 'ip', in: 'query', description: 'The address the request came from', schema: { type: 'string' } },
    { name: 'before', in: 'query', description: 'Only events with a seq below this (the next page)', schema: { type: 'integer' } },
    { name: 'limit', in: 'query', description: 'Events per page, 1 to 500 (default 100)', schema: { type: 'integer' } },
  ],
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
  addAuditDetail({ filter: filterText(filter) })
  try {
    const { events, next_before } = await readAudit(auditDir(), filter, page)
    return Response.json({ events, next_before, head: auditHead() }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[audit] log unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'The audit log is unreadable' }, { status: 500 })
  }
})
