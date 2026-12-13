import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/claudeCode'

export const openapi = { mcp: false, summary: 'Revoke the access token making this call (the desktop app signing out)', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!p.tokenId) return Response.json({ error: 'only an access token can revoke itself' }, { status: 400 })
  try {
    const ok = revokeTokenAndKeys(p.tokenId, p.sub)
    return ok ? Response.json({ revoked: p.tokenId }) : Response.json({ error: 'Token not found' }, { status: 404 })
  } catch (err) {
    console.error('[tokens] store unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'Token store unreadable' }, { status: 500 })
  }
}
