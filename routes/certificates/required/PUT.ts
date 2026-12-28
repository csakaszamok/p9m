import { requirePrincipal } from '../../../services/principal'
import { asCaller, throwSignIn } from '../../../services/login/asCaller'
import { hostInfo } from '../../../services/hostInfo'
import { byAdminScript, shownNow } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { syncConsoleTls, turnOn } from '../../../services/consoleTls'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail } from '../../../services/audit/context'

export const openapi = {
  // Not an MCP tool: a person decides it, in the browser or at the server (scripts/certificates.mjs)
  mcp: false,
  summary: 'Turn the switch on or off: the console, the Hub and the apps ask everyone for a client certificate (admin, signed in with a browser). On: only from a browser that shows a valid certificate of yours. strict, with on: nobody without one gets any answer from outside, and the -tcp and -docker addresses are closed; refused while a port of Purgatorium itself is open to other machines; from there the way back is at the server, scripts/certificates.mjs off',
  tags: ['certificates'],
  requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['required'], properties: { required: { type: 'boolean' }, strict: { type: 'boolean' } } } } } },
}

export default audited('PUT certificates/required', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  if (p.via !== 'session' && !byAdminScript()) return Response.json({ error: 'Only when signed in with a browser, not with a token' }, { status: 403 })
  const { required, strict = false } = await req.json().catch(() => ({})) as { required?: unknown; strict?: unknown }
  if (typeof required !== 'boolean') return Response.json({ error: 'required must be true or false' }, { status: 400 })
  if (typeof strict !== 'boolean' || (strict && !required)) return Response.json({ error: 'strict must be true or false, and true only with required' }, { status: 400 })
  addAuditDetail({ required, ...(required ? { strict } : {}) })
  // A way past Traefik would make it say more than it does. Not known is not none
  if (strict) {
    let open: string[]
    try { open = (await hostInfo(p, ['openPorts'])).openPorts } catch (err) {
      throwSignIn(err)
      return Response.json({ error: `Whether a port of Purgatorium is open to other machines could not be looked up, so the strict mode stays off: ${err instanceof Error ? err.message : err}` }, { status: 503 })
    }
    if (open.length) return Response.json({ error: `Other machines reach Purgatorium past the certificate check at ${open.join(', ')}. Close that first: for p9m set P9M_API_BIND=127.0.0.1 in .env; for traefik and registry take their ports out of your docker-compose override file. Then docker compose up -d` }, { status: 409 })
  }
  // Traefik asks for one at the apps and the Hub too, or no more
  const turn = () => asCaller(p, proof => login().call('certificates.require', { proof, on: required, ...(strict ? { strict } : {}), ...shownNow() }), 'certificates')
  const r = await (required ? turnOn(turn) : turn())
  if (r instanceof Response) return r
  if (!r.ok && r.why === 'http') return Response.json({ error: 'PUBLIC_URL in .env is not an https:// address, and a browser shows a certificate over HTTPS only: set up HTTPS first (docs/https.md)' }, { status: 409 })
  if (!r.ok) return Response.json({ error: 'This browser did not show a valid certificate of yours: put one on this device first, then close the browser and open this page with it (HTTPS)' }, { status: 409 })
  // Switched is switched, whatever comes of this: it is tried again
  if (!required) await syncConsoleTls().catch(err => console.error('[tls] dynamic/console.yml:', err instanceof Error ? err.message : err))
  return Response.json({ required, strict })
})
