import { requirePrincipal } from '../../../services/principal'
import { shownNow } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'

export const openapi = { mcp: false, summary: 'Whether the console asks for a client certificate: { required, shown, certificate }; shown: this request came with a valid one of yours; certificate: its { name, expires_at }, else null', tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('GET certificates/required', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const { required, owner, name, expires_at } = await login().call('certificates.check', shownNow())
  const shown = owner === p.sub
  return Response.json({ required, shown, certificate: shown ? { name, expires_at } : null })
})
