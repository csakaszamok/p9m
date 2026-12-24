import { qemuNamed, runtimeAllowed } from '../../services/allowedRuntimes'
import { hostInfo } from '../../services/hostInfo'
import { requirePrincipal } from '../../services/principal'
import { listRuntimes } from '../../services/runtimeLoader'
import { audited } from '../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_runtimes' },
  summary: 'List the runtimes new sandboxes may use (how a sandbox runs: sysbox, sysbox-vm, kata, qemu; ALLOWED_RUNTIMES), and why one cannot run on this host',
  tags: ['templates'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'The runtimes; default is the one used when a create request names none; missing says why a runtime cannot run on this host (a create with it is refused), null when it can; docker is false for a runtime that runs no Docker (VM: only the empty template, apps from declared ports); instant is true for the default one while the server keeps sandboxes ready (SANDBOX_POOL) that the caller can be given: a create without a name, with the empty template and no settings of its own is given one of them',
      content: {
        'application/json': {
          schema: {
            type: 'array',
            items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, default: { type: 'boolean' }, missing: { type: 'string', nullable: true }, docker: { type: 'boolean' }, instant: { type: 'boolean' } } }
          }
        }
      }
    },
    401: { description: 'Unauthorized' }
  }
}

export default audited('GET runtimes', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const { defaultRuntime: def, instant } = await hostInfo(p, ['defaultRuntime', 'instant'])
  const wrongHost = !qemuNamed() && !(await hostInfo(p, ['desktopWindows'])).desktopWindows
  // qemu on a host it is not for stays hidden; the rest say why they cannot run here (e.g. sysbox not installed, no KVM)
  const shown = listRuntimes().filter(r => runtimeAllowed(r.name) && !(r.name === 'qemu' && wrongHost))
  return Response.json(await Promise.all(shown.map(async r => ({ name: r.name, description: r.description, default: r.name === def, missing: (await hostInfo(p, ['runtimeMissing'], r.name)).runtimeMissing, docker: r.capabilities?.docker !== false, instant: r.name === def && instant }))))
})
