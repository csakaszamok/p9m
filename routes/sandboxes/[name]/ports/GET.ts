import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { capabilitiesOf } from '../../../../services/capabilities'
import { LABELS_SANDBOX, readPorts } from '../../../../services/declaredPorts'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'get_ports' },
  summary: "List a VM sandbox's declared ports (the ports that get addresses in a sandbox without Docker)",
  description: 'Owner or admin. Only for a sandbox whose runtime runs no Docker (VM (no Docker), runtime sysbox-vm): its apps are the ports declared here, not containers\' labels. Each port: `{port, name, type: "http"|"tcp", access?, allow?}`; its address is `<raw>-<name>.<apps domain>`, and `<raw>-<name>-tcp.<apps domain>` when it is type tcp or public.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ name, ports }' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's apps come from its containers' labels (a Docker sandbox)" },
  },
}

export default audited('GET sandboxes/[name]/ports', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  try { await getOwnedSandbox(p, name) } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
  }
  if (capabilitiesOf(name).apps !== 'declared') return Response.json({ error: LABELS_SANDBOX }, { status: 409 })
  return Response.json({ name, ports: readPorts(name) })
})
