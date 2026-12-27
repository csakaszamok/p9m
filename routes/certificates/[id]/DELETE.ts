import { requirePrincipal } from '../../../services/principal'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../services/audit/context'

export const openapi = { mcp: false, summary: 'Revoke a client certificate (admin: anyone\'s). The list shows each user\'s 20 revoked last. Not with a personal access token', tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('DELETE certificates/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot revoke a certificate: sign in in the browser' }, { status: 403 })
  const id = new URL(req.url).pathname.split('/')[2]
  const r = await asCaller(p, proof => login().call('certificates.revoke', { proof, id }), 'certificates')
  if (r instanceof Response) return r
  if (!r) return Response.json({ error: 'Certificate not found' }, { status: 404 })
  setAuditTarget({ kind: 'certificate', name: id, owner: r.owner })
  addAuditDetail({ name: r.name })
  return Response.json({ revoked: id })
})
