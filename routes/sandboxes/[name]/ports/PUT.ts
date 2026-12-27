import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { capabilitiesOf } from '../../../../services/capabilities'
import { LABELS_SANDBOX, readPorts, validatePorts, type DeclaredPort } from '../../../../services/declaredPorts'
import { executor } from '../../../../services/executor'
import { forgetAppLinks, rememberDeclaredAccess } from '../../../../services/appLinks'
import { rebuildAccessIndex } from '../../../../services/appAccess/traefik'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'set_ports' },
  summary: "Set a VM sandbox's declared ports: which ports get web (and TCP) addresses",
  description: 'Owner or admin; replaces the whole list. Only for a sandbox whose runtime runs no Docker (VM (no Docker), runtime sysbox-vm). Each port: `{port, name, type: "http"|"tcp", access?: "public"|"certificate"|"domain"|"invited"|"owner", allow?: string[]}` (allow only with invited, emails and @domains). The address is `<raw>-<name>.<apps domain>`; a `-tcp` address (reachable without signing in) only for type tcp or access public. Refused (400, naming the entry): port 22 and 65000 up, a name not a DNS label, the names shell, docker, p9m-wake and claude-code, names ending in -tcp or -docker, a name or port twice, more than 50. A running machine picks the list up at once (applied: true); an asleep one at its next start (applied: false): saving does not wake it.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['ports'], properties: { ports: { type: 'array', items: { type: 'object', required: ['port', 'name', 'type'], properties: { port: { type: 'integer', example: 8080 }, name: { type: 'string', example: 'web' }, type: { type: 'string', enum: ['http', 'tcp'] }, access: { type: 'string', enum: ['public', 'certificate', 'domain', 'invited', 'owner'] }, allow: { type: 'array', items: { type: 'string' } } } } } } } } },
  },
  responses: {
    200: { description: '{ name, ports, applied }: applied is false when the machine is asleep or did not take the new list yet (it does at its next start)' },
    400: { description: 'An entry is not valid (the error names it), or the body is not { ports: [...] }' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's apps come from its containers' labels (a Docker sandbox)" },
  },
}

/** For the audit log: who may open each port, e.g. 'web:8080/http public, api:3000/http invited(3)'. */
// Most open first: the detail is cut at 512 characters, and 50 ports with long names are more. The counts come first,
// then the ports open to everyone, so what matters most is never what is cut off
const LEVELS = ['public', 'certificate', 'domain', 'invited', 'owner'] as const

function portsText(ports: DeclaredPort[]): string {
  if (!ports.length) return 'none'
  const levelOf = (p: DeclaredPort) => p.access ?? 'owner'
  const counts = LEVELS.map(l => [l, ports.filter(p => levelOf(p) === l).length] as const).filter(([, n]) => n).map(([l, n]) => `${n} ${l}`)
  const sorted = [...ports].sort((a, b) => LEVELS.indexOf(levelOf(a)) - LEVELS.indexOf(levelOf(b)))
  return `${counts.join(', ')}: ` + sorted.map(p => {
    const access = levelOf(p)
    return `${p.name}:${p.port}/${p.type} ${access === 'invited' ? `invited(${p.allow?.length ?? 0})` : access}`
  }).join(', ')
}

export default audited('PUT sandboxes/[name]/ports', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  let sandbox: { status: string }
  try { sandbox = await getOwnedSandbox(p, name) } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
  }
  if (capabilitiesOf(name).apps !== 'declared') return Response.json({ error: LABELS_SANDBOX }, { status: 409 })
  let body: unknown
  try { body = await req.json() } catch { return Response.json({ error: 'Body must be a JSON object' }, { status: 400 }) }
  const v = validatePorts((body as { ports?: unknown } | null)?.ports)
  if ('error' in v) return Response.json({ error: v.error }, { status: 400 })
  addAuditDetail({ ports: portsText(v.ports) })
  await executor().call(p, 'sandbox.setPorts', { name, ports: v.ports, reload: false })
  // Who may open each app applies now, asleep too: lowering it closes the address at once (Traefik reads the remembered
  // levels every 2 s; forwardAuth's index is rebuilt here), before the machine is asked, which may take a while. As they
  // are saved now: of two changes at once, the later one's
  rememberDeclaredAccess(name, readPorts(name))
  rebuildAccessIndex()
  // An asleep machine reads the files when it starts: saving never wakes it
  let applied = false
  if (sandbox.status === 'running') applied = (await executor().call(p, 'sandbox.setPorts', { name, reload: true })).applied
  forgetAppLinks(name)
  return Response.json({ name, ports: v.ports, applied })
})
