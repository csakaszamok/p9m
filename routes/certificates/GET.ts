import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'

export const openapi = { mcp: false, summary: "Your client certificates (admin: everyone's)", tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('GET certificates', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const list = await asCaller(p, proof => login().call('certificates.list', { proof }), 'certificates')
  return list instanceof Response ? list : Response.json(list)
})
