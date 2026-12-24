import { requirePrincipal } from '../../../services/principal'
import { asCaller } from '../../../services/login/asCaller'
import { revokeTokenAndKeys } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../services/audit/context'

export const openapi = { mcp: false, summary: 'Revoke the access token making this call (the desktop app signing out)', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/self', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!p.tokenId) return Response.json({ error: 'only an access token can revoke itself' }, { status: 400 })
  const id = p.tokenId
  setAuditTarget({ kind: 'token', name: id, owner: p.sub })
  const behind = await asCaller(p, () => revokeTokenAndKeys(p, id), 'tokens')
  if (behind instanceof Response) return behind
  if (!behind) return Response.json({ error: 'Token not found' }, { status: 404 })
  if (behind.length) addAuditDetail({ not_updated: behind })
  return Response.json({ revoked: id, ...(behind.length ? { not_updated: behind } : {}) })
})
