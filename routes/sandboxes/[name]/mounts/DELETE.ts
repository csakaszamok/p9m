import { requirePrincipal } from '../../../../services/principal'
import { mountRoute } from '../../../../services/mountRoute'
import { removeMount } from '../../../../services/sandboxSettings'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'remove_sandbox_mount' },
  summary: 'Unmount a host folder from the sandbox (admin)',
  description: 'Admin only: removes the host mount on this target (also when HOST_MOUNT_ROOTS is no longer set). The sandbox container is recreated as for adding one. Its other mounts with Purgatorium\'s own files, no longer allowed, go with it.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'target', in: 'query', required: true, description: 'The mount\'s path inside the sandbox, e.g. /mnt/team', schema: { type: 'string' } }],
  responses: {
    200: { description: '{ name, mounts }: the sandbox\'s mounts after the change; also_removed: the others that went with it (only when there are any); deep_sleep: true when a sandbox that was asleep has no containers since, not_moved saying what still keeps it from starting' },
    400: { description: 'No target given' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not the administrator' },
    404: { description: 'Sandbox not found, or no mount on that target' },
    409: { description: 'Docker refused the change, or the sandbox is being backed up or restored: its mounts are as they were (error says so when its container could not be brought back and it is now in deep sleep)' },
  },
}

export default audited('DELETE sandboxes/[name]/mounts', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const target = new URL(req.url).searchParams.get('target')
  if (!target) return Response.json({ error: 'target is required: the mount\'s path inside the sandbox' }, { status: 400 })
  addAuditDetail({ target })
  return mountRoute(req, p, async (name, status) => {
    const { mounts, also, deepSleep } = await removeMount(p, name, status, target)
    const asleep = deepSleep ? { deep_sleep: true as const, ...(deepSleep.why ? { not_moved: deepSleep.why } : {}) } : {}
    if (!also.length) return { mounts, ...asleep }
    addAuditDetail({ also: also.map(m => m.target).join(', ') })
    return { mounts, also_removed: also, ...asleep }
  })
})
