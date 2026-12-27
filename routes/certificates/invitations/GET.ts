import { requirePrincipal } from '../../../services/principal'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'
import { audited } from '../../../services/audit/audited'

export const openapi = { mcp: false, summary: "Your invitation links that are still open, without the links themselves (admin: everyone's)", tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('GET certificates/invitations', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const list = await asCaller(p, proof => login().call('invitations.list', { proof }), 'certificates')
  return list instanceof Response ? list : Response.json(list)
})
