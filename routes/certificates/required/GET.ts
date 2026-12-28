import { requirePrincipal } from '../../../services/principal'
import { shownNow } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'

export const openapi = { mcp: false, summary: 'Whether the server asks for a client certificate: { required, strict, shown, certificate }; strict: before it answers anything at all; shown: this request came with a valid one of yours; certificate: its { name, expires_at }, else null', tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('GET certificates/required', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const { required, strict, owner, name, expires_at } = await login().call('certificates.check', shownNow())
  const shown = owner === p.sub
  return Response.json({ required, strict, shown, certificate: shown ? { name, expires_at } : null })
})
