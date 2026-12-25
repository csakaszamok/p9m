import { BETA_RUNTIMES, qemuNamed, runtimeAllowed, runtimeNamed } from '../../services/allowedRuntimes'
import { hostInfo } from '../../services/hostInfo'
import { requirePrincipal } from '../../services/principal'
import { listRuntimes } from '../../services/runtimeLoader'
import { audited } from '../../services/audit/audited'
import { messageOf } from '../../services/egress/rules'
import type { Caller } from '../../services/executor/types'

export const openapi = {
  mcp: { name: 'list_runtimes' },
  summary: 'List the runtimes new sandboxes may use (how a sandbox runs: sysbox, sysbox-vm, gvisor, kata, qemu; ALLOWED_RUNTIMES), and why one cannot run on this host',
  tags: ['templates'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'The runtimes; default is the one used when a create request names none (none is marked while the host cannot be asked which); missing says why a runtime cannot run on this host (a create with it is refused), null when it can; docker is false for a runtime that runs no Docker (VM: only the empty template, apps from declared ports); beta marks a runtime that is still beta; gvisor is left out where it cannot run, unless it is the default, the host is Docker Desktop or ALLOWED_RUNTIMES names it; instant is true for the default one while the server keeps sandboxes ready (SANDBOX_POOL) that the caller can be given: a create with the empty template and no settings of its own is given one of them',
      content: {
        'application/json': {
          schema: {
            type: 'array',
            items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, default: { type: 'boolean' }, missing: { type: 'string', nullable: true }, docker: { type: 'boolean' }, instant: { type: 'boolean' }, beta: { type: 'boolean' } } }
          }
        }
      }
    },
    401: { description: 'Unauthorized' }
  }
}

/** false too where the host cannot be asked */
const onDockerDesktop = (p: Caller): Promise<boolean> =>
  hostInfo(p, ['os']).then(h => h.os.OperatingSystem === 'Docker Desktop', () => false)

export default audited('GET runtimes', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // A default that cannot be told (Docker names no system yet) marks none here; a create without a runtime is refused
  const { defaultRuntime: def, instant } = await hostInfo(p, ['defaultRuntime', 'instant']).catch(() => ({ defaultRuntime: null, instant: false }))
  const wrongHost = !qemuNamed() && !(await hostInfo(p, ['desktopWindows'])).desktopWindows
  // qemu on a host it is not for stays hidden; the rest say why they cannot run here (e.g. sysbox not installed, no KVM)
  const shown = listRuntimes().filter(r => runtimeAllowed(r.name) && !(r.name === 'qemu' && wrongHost))
  const listed = await Promise.all(shown.map(async r => {
    // A host that cannot be asked what it is fails gvisor's question only, never the whole answer
    const missing = await hostInfo(p, ['runtimeMissing'], r.name).then(h => h.runtimeMissing, err => {
      if (r.name !== 'gvisor') throw err
      return messageOf(err)
    })
    // gvisor is in the default list: a Linux server that never set it up is not told about it, unless it is its default
    if (r.name === 'gvisor' && r.name !== def && missing && !runtimeNamed('gvisor') && !await onDockerDesktop(p)) return []
    return [{ name: r.name, description: r.description, default: r.name === def, missing, docker: r.capabilities?.docker !== false, instant: r.name === def && instant, beta: BETA_RUNTIMES.includes(r.name) }]
  }))
  return Response.json(listed.flat())
})
