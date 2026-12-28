import { requirePrincipal } from '../../services/principal'
import { asCaller } from '../../services/login/asCaller'
import { certificateFor, secretJson } from '../../services/certificateRequest'
import { syncConsoleTls } from '../../services/consoleTls'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../services/audit/context'

// Not for MCP: the answer holds a private key and its password
export const openapi = {
  mcp: false,
  summary: 'Make a client certificate for one device (shown once: a .p12 file in base64 and its password, and the same as pem, unencrypted, for a program). Not with a personal access token',
  tags: ['certificates'],
  security: [{ bearerAuth: [] }],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['name'], properties: {
    name: { type: 'string', maxLength: 40, example: 'phone', description: 'The device it is for' },
    owner: { type: 'string', example: 'ann@example.com', description: 'For another user (admin only); yours without it' },
    sandbox: { type: 'string', example: 'p9m-k3v9-shop', description: 'It opens the apps of this sandbox alone (yours; the admin: any), not the console. Without it: everything its owner may open' },
    program: { type: 'boolean', description: 'Only with a sandbox: for a program or an agent that works in it. It counts beside an access token limited to that sandbox (of the same user) and, in the registry, beside that or the sandbox\'s registry password' }
  } } } } }
}

export default audited('POST certificates', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const what = await certificateFor(req, p)
  if (what instanceof Response) return what
  const r = await asCaller(p, proof => login().call('certificates.make', { proof, ...what }), 'certificates')
  if (r instanceof Response) return r
  if ('error' in r) return Response.json({ error: r.error }, { status: r.status })
  // The first one made the CA: from now on Traefik asks for its certificates. Made is made, whatever comes of this
  await syncConsoleTls().catch(err => console.error('[tls] dynamic/console.yml:', err instanceof Error ? err.message : err))
  setAuditTarget({ kind: 'certificate', name: r.info.id, owner: r.info.owner })
  addAuditDetail({ name: r.info.name, ...(r.info.sandbox ? { sandbox: r.info.sandbox } : {}), ...(r.info.program ? { program: true } : {}), expires_at: r.info.expires_at })
  return secretJson({ ...r.info, file: r.file, password: r.password, pem: r.pem }, 201)
})
