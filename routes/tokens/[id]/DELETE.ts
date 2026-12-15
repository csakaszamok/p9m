import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/claudeCode'
import { audited } from '../../../services/audit/audited'

export const openapi = { mcp: { name: 'revoke_token' }, summary: 'Revoke a personal access token', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  try {
    const ok = revokeTokenAndKeys(id, p.role === 'admin' ? undefined : p.sub)
    return ok ? Response.json({ revoked: id }) : Response.json({ error: 'Token not found' }, { status: 404 })
  } catch (err) {
    console.error('[tokens] store unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'Token store unreadable' }, { status: 500 })
  }
})
