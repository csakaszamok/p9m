import { requirePrincipal } from '../../../services/principal'
import { shownNow } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'

export const openapi = { mcp: false, summary: 'Whether the console asks for a client certificate: { required, shown }; shown: this request came with a valid one of yours', tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('GET certificates/required', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const { required, owner } = await login().call('certificates.check', shownNow())
  return Response.json({ required, shown: owner === p.sub })
})
