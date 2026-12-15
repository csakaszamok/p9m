import { requirePrincipal } from '../../../services/principal'
import { verifyAudit } from '../../../services/audit/verify'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'verify_audit_log' },
  summary: "The audit log's chain check (admin): whether every line is whole and chained to the one before",
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ ok, files, events, first_seq, last_seq, last_hash, after_prune: it starts after older events were pruned, broken?: { file, line, reason: json | hash | prev | seq } }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only the administrator' },
  },
}

export default audited('GET audit/verify', (req: Request): Response => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  try {
    return Response.json(verifyAudit(), { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[audit] log unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'The audit log is unreadable' }, { status: 500 })
  }
})
