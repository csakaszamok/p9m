import { requirePrincipal } from '../../../services/principal'
import { verifyAuditInChild } from '../../../services/audit/verify'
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
    500: { description: 'The check could not run' },
  },
}

// The check runs in a child process: a big log is hashed without holding up the server
export default audited('GET audit/verify', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  try {
    return Response.json(await verifyAuditInChild(), { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[audit] the chain check failed:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'The audit log could not be checked' }, { status: 500 })
  }
})
