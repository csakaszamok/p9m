import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'

export const openapi = { mcp: { name: 'list_tokens' }, summary: 'List personal access tokens (admin: all)', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('GET tokens', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const list = await asCaller(p, proof => login().call('tokens.list', { proof }), 'tokens')
  return list instanceof Response ? list : Response.json(list)
})
