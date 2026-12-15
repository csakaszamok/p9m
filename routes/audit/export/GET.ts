import { requirePrincipal } from '../../../services/principal'
import { auditDir } from '../../../services/audit/index'
import { filterText, parseFilter, streamAudit } from '../../../services/audit/read'
import type { AuditFilter } from '../../../services/audit/read'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail } from '../../../services/audit/context'

export const openapi = {
  // A file to download, not a tool's answer
  mcp: false,
  summary: 'The audit log (admin) as a file: the whole filtered set, oldest first, as JSON lines or CSV',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'format', in: 'query', description: 'jsonl (default) or csv', schema: { type: 'string' } },
    { name: 'from', in: 'query', description: 'The filter, as in GET /audit: from, to, actor, action, target, owner, outcome, ip', schema: { type: 'string' } },
  ],
  responses: {
    200: { description: 'The file (content-disposition: attachment)' },
    400: { description: 'A filter or format that is not one' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only the administrator' },
  },
}

const TYPES = { jsonl: 'application/x-ndjson; charset=utf-8', csv: 'text/csv; charset=utf-8' }

/** audit-<from>-<to>.<ext>, by date; audit-all without a range */
function fileName(f: AuditFilter, ext: string): string {
  if (!f.from && !f.to) return `audit-all.${ext}`
  return `audit-${f.from?.slice(0, 10) ?? 'start'}-${f.to?.slice(0, 10) ?? 'now'}.${ext}`
}

export default audited('GET audit/export', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  const q = new URL(req.url).searchParams
  const format = q.get('format') ?? 'jsonl'
  if (format !== 'jsonl' && format !== 'csv') return Response.json({ error: 'format: jsonl or csv' }, { status: 400 })
  const filter = parseFilter(q)
  if ('error' in filter) return Response.json({ error: filter.error }, { status: 400 })
  addAuditDetail({ filter: filterText(filter), format })
  return new Response(streamAudit(auditDir(), filter, format), {
    headers: {
      'Content-Type': TYPES[format],
      'Content-Disposition': `attachment; filename="${fileName(filter, format)}"`,
      'Cache-Control': 'no-store',
    },
  })
})
