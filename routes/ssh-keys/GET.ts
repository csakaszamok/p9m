import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'

export const openapi = { mcp: { name: 'list_ssh_keys' }, summary: 'Your SSH public keys (they let you into your sandboxes as root)', tags: ['ssh-keys'], security: [{ bearerAuth: [] }] }

export default audited('GET ssh-keys', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const list = await asCaller(p, proof => login().call('sshKeys.list', { proof }), 'ssh-keys')
  return list instanceof Response ? list : Response.json(list)
})
