import { requirePrincipal } from '../../../services/principal'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../services/audit/context'

export const openapi = { mcp: false, summary: 'Revoke a client certificate (admin: anyone\'s). The list shows each user\'s 20 revoked last', tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('DELETE certificates/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  const r = await asCaller(p, proof => login().call('certificates.revoke', { proof, id }), 'certificates')
  if (r instanceof Response) return r
  if (!r) return Response.json({ error: 'Certificate not found' }, { status: 404 })
  setAuditTarget({ kind: 'certificate', name: id, owner: r.owner })
  addAuditDetail({ name: r.name })
  return Response.json({ revoked: id })
})
