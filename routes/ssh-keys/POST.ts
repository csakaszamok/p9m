import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { login } from '../../services/login/index'
import { refreshOwnerSandboxes } from '../../services/sandboxKeys'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../services/audit/context'

export const openapi = {
  mcp: { name: 'add_ssh_key' },
  summary: 'Add an SSH public key: it lets you into all your sandboxes with SSH as root',
  tags: ['ssh-keys'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['key'], properties: {
    key: { type: 'string', example: 'ssh-ed25519 AAAAC3Nza… me@laptop' },
    name: { type: 'string', maxLength: 80, description: "Defaults to the key's comment" }
  } } } } }
}

export default audited('POST ssh-keys', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const { key, name } = await req.json().catch(() => ({})) as { key?: unknown; name?: unknown }
  if (typeof key !== 'string') return Response.json({ error: 'key must be an SSH public key' }, { status: 400 })
  if (name !== undefined && typeof name !== 'string') return Response.json({ error: 'name must be a string' }, { status: 400 })
  const r = await asCaller(p, proof => login().call('sshKeys.add', { proof, key, ...(name !== undefined ? { name } : {}) }), 'ssh-keys')
  if (r instanceof Response) return r
  if ('error' in r) return Response.json({ error: r.error }, { status: r.status })
  setAuditTarget({ kind: 'ssh-key', name: r.info.id, owner: p.sub })
  addAuditDetail({ name: r.info.name, type: r.info.type, fingerprint: r.info.fingerprint })
  await refreshOwnerSandboxes(p, p.sub)
  return Response.json(r.info, { status: 201 })
})
