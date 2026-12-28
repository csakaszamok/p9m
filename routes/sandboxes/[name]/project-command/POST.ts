import { requirePrincipal } from '../../../../services/principal'
import { getOwnedMeta } from '../../../../services/access'
import { hasDocker } from '../../../../services/capabilities'
import { asCaller, throwSignIn } from '../../../../services/login/asCaller'
import { login } from '../../../../services/login/index'
import { secretJson } from '../../../../services/certificateRequest'
import { syncConsoleTls } from '../../../../services/consoleTls'
import { projectCommands } from '../../../../services/invite/link'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  // Not for MCP: whoever runs the command gets a token and a certificate
  mcp: false,
  summary: "In the strict mode: a command, for a machine without a certificate, that makes a project's .p9m folder with a new token and a client certificate for this sandbox alone. It works once, for 5 minutes. Not with a personal access token",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    201: { description: '{ command, windows, expires_in }: for macOS, Linux and Git Bash; for PowerShell and the Command Prompt' },
    401: { description: 'Unauthorized' },
    403: { description: 'With a personal access token' },
    404: { description: 'Sandbox not found' },
    409: { description: 'Not in the strict mode, too many commands wait to be used, or p9m-invite is not there' },
  },
}

export default audited('POST sandboxes/[name]/project-command', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot make a certificate: sign in in the browser' }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  let of: { name: string; owner: string }
  try { of = await getOwnedMeta(p, name) } catch (err) { throwSignIn(err); return Response.json({ error: `Sandbox not found: ${name}` }, { status: 404 }) }
  // Its owner's, also when the admin asks
  const r = await asCaller(p, proof => login().call('projects.make', { proof, sandbox: of.name, docker: hasDocker(of.name), ...(of.owner !== p.sub ? { owner: of.owner } : {}) }), 'certificates')
  if (r instanceof Response) return r
  if ('error' in r) return Response.json({ error: r.error }, { status: r.status })
  // The way in
  await syncConsoleTls().catch(err => console.error('[tls] dynamic/console.yml:', err instanceof Error ? err.message : err))
  return secretJson({ ...projectCommands(r.code), expires_in: 300 }, 201)
})
