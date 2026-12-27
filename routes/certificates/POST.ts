import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { syncConsoleTls } from '../../services/consoleTls'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../services/audit/context'

// Not for MCP: the answer holds a private key and its password
export const openapi = {
  mcp: false,
  summary: 'Make a client certificate for one device (shown once: a .p12 file in base64 and its password). Not with a personal access token',
  tags: ['certificates'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: {
    name: { type: 'string', maxLength: 40, example: 'phone', description: 'The device it is for' },
    owner: { type: 'string', example: 'ann@example.com', description: 'For another user (admin only); yours without it' }
  } } } } }
}

export default audited('POST certificates', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot make a certificate: sign in in the browser' }, { status: 403 })
  const { name, owner } = await req.json().catch(() => ({})) as { name?: unknown; owner?: unknown }
  if (typeof name !== 'string' || name.length > 200) return Response.json({ error: 'name must be 1-40 characters: the device it is for' }, { status: 400 })
  if (owner !== undefined && (typeof owner !== 'string' || !owner || owner.length > 320)) return Response.json({ error: 'owner must be a user: admin or an e-mail address' }, { status: 400 })
  if (owner !== undefined && p.role !== 'admin') return Response.json({ error: 'Only the admin makes a certificate for another user' }, { status: 403 })
  const r = await asCaller(p, proof => login().call('certificates.make', { proof, name, ...(owner !== undefined ? { owner } : {}) }), 'certificates')
  if (r instanceof Response) return r
  if ('error' in r) return Response.json({ error: r.error }, { status: r.status })
  // The first one made the CA: from now on Traefik asks for its certificates. Made is made, whatever comes of this
  await syncConsoleTls().catch(err => console.error('[tls] dynamic/console.yml:', err instanceof Error ? err.message : err))
  setAuditTarget({ kind: 'certificate', name: r.info.id, owner: r.info.owner })
  addAuditDetail({ name: r.info.name, expires_at: r.info.expires_at })
  return Response.json({ ...r.info, file: r.file, password: r.password }, { status: 201, headers: { 'cache-control': 'no-store' } })
})
