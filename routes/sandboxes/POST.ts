import { requirePrincipal } from '../../services/principal'
import { createSandboxRequest } from '../../services/sandboxCreate'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../services/audit/context'
import { fullSandboxName } from '../../services/ui/activatePage'
import { MOUNTS_MAX } from '../../services/hostMounts'

export const openapi = {
  mcp: { name: 'create_sandbox' },
  summary: 'Create sandbox',
  description: 'The server names the new sandbox: the answer has its name (six letters and digits, k3x9q2, behind the prefix). No name can be given; a request with one is refused.',
  tags: ['sandboxes'],
  requestBody: {
    required: false,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            runtime: { type: 'string', example: 'sysbox', description: 'How the sandbox runs (GET /runtimes). Omit for DEFAULT_RUNTIME (auto: gvisor wherever Docker has it, else qemu on Docker Desktop for Windows with KVM, else sysbox); kata where allowed (opt-in).' },
            template: { type: 'string', example: 'claude-code', description: 'What runs inside (GET /templates). Omit for DEFAULT_TEMPLATE (empty: no starter stack).' },
            cpus: { type: 'number', example: 2, description: 'CPU limit (cores). Default SANDBOX_CPUS; users up to SANDBOX_MAX_CPUS, the admin up to the host.' },
            memory: { type: 'string', example: '4g', description: 'Memory limit (512m, 4g). Default SANDBOX_MEMORY; users up to SANDBOX_MAX_MEMORY, the admin up to the host.' },
            disk: { type: 'string', example: '50g', description: 'Admin only: its disk limit, at least 1g. Default SANDBOX_DISK.' },
            ssh_keys: { type: 'array', maxItems: 10, items: { type: 'string' }, description: 'Extra SSH public keys for this sandbox only (your keys from /ssh-keys always get in)' },
            owner: { type: 'string', description: 'Admin only: who the sandbox belongs to, someone who can sign in here. Omit for the caller.' },
            mounts: { type: 'array', maxItems: 50, items: { type: 'object', required: ['host'], properties: { host: { type: 'string', example: '/srv/shared/team' }, target: { type: 'string', example: '/mnt/team' }, readonly: { type: 'boolean', default: false } } }, description: 'Admin only: host folders in the sandbox from its start, each as POST /sandboxes/{name}/mounts takes one' },
            create_inner_stack: { type: 'boolean', default: true, description: "Whether to deploy the template's starter stack, as it is (it cannot be changed; deploy your own apps afterwards)" },
            stack_in_background: { type: 'boolean', default: false, description: "true: answer once the sandbox runs, and start the template's stack afterwards: its images may take minutes. GET /sandboxes/:name has starter_stack until it is up" },
            idle_timeout: { type: 'string', pattern: '^([1-9][0-9]*(s|m|h|d)|0|off)$', example: '30m', description: 'Stop the sandbox after this long without HTTP traffic; the next request wakes it. Days are kept as hours (1d = 24h). 0 or off = never. Omit for template idle_timeout (default 30m).' },
            deep_sleep_after: { type: 'string', pattern: '^([1-9][0-9]*(m|h|d)|0|off)$', example: '7d', description: 'Take the sandbox down (containers + network freed, data kept) after it has been stopped this long; the next request rebuilds it. "off" disables. Omit for template deep_sleep_after (default 7d).' }
          }
        }
      }
    }
  },
  responses: {
    201: {
      description: 'Sandbox created — certs returned only once; without them where the server lets nobody in without a client certificate: that opens the sandbox\'s Docker too',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              name: { type: 'string', example: 'p9m-k3x9q2', description: 'The name the server gave it. Without a runtime, a template or limits of its own it may be one that was ready already (GET /runtimes: instant).' },
              docker_host: { type: 'string', example: '' },
              ca_cert: { type: 'string' },
              client_cert: { type: 'string' },
              client_key: { type: 'string' },
              registry_url: { type: 'string', example: 'registry.my.local' },
              registry_username: { type: 'string' },
              registry_password: { type: 'string' },
              tunnel_urls: { type: 'array', items: { type: 'string' } },
              docker_starting: { type: 'boolean', description: "true: made without a starter stack, and its own Docker is still starting. A shell works already; try docker commands again for a few seconds" },
              extras: { type: 'object', additionalProperties: { type: 'string' }, description: 'Template-specific outputs (e.g. portainer_password, portainer_url)' }
            }
          }
        }
      }
    },
    400: { description: 'Invalid body (a name in it among others), a host folder that may not be mounted, or a template that needs one without it or has no image for this host\'s processor: nothing was made' },
    401: { description: 'Unauthorized' },
    403: { description: 'mounts, owner or disk from someone else than the administrator' },
    409: { description: 'Sandbox limit reached, or host mounts are off on this server' },
    503: { description: 'No free sandbox name, ports, subnet (SANDBOX_SUBNET_POOL) or Docker network' }
  },
  security: [{ bearerAuth: [] }],
}

/** For the audit log, from a body that nothing has checked yet: its texts only, and no more of them than a create takes */
const mountWords = (mounts: unknown[]): string => mounts.slice(0, MOUNTS_MAX).map(m => {
  const { host, target, readonly } = (m ?? {}) as Record<string, unknown>
  return `${typeof host === 'string' ? host : ''}:${typeof target === 'string' ? target : ''}:${readonly === true ? 'ro' : 'rw'}`
}).join(', ')

export default audited('POST sandboxes', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const body = await req.json().catch(() => ({}))
  const fields = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  addAuditDetail({ template: fields.template, runtime: fields.runtime, disk: fields.disk })
  if (Array.isArray(fields.mounts)) addAuditDetail({ mounts: mountWords(fields.mounts) })
  const res = await createSandboxRequest(p, fields)
  // The full name it made: only the answer has it
  if (res.status === 201) {
    const made = await res.clone().json().catch(() => null) as { name?: unknown } | null
    if (typeof made?.name === 'string') setAuditTarget({ kind: 'sandbox', name: fullSandboxName(made.name) })
  }
  // A browser needs no Docker keys: in the console they are in the zip only
  if (res.status === 201 && p.via === 'session' && p.role !== 'admin') {
    const { ca_cert: _ca, client_cert: _cert, client_key: _key, registry_password: _pw, ...rest } = await res.json() as Record<string, unknown>
    return Response.json(rest, { status: 201 })
  }
  return res
})
