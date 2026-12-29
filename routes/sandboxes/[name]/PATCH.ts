import { requirePrincipal } from '../../../services/principal'
import { throwSignIn } from '../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../services/access'
import { validateSleepSettings, sleepSettingsOf, sleepLimitError } from '../../../services/sleepSettings'
import { checkLimits, parseDiskLimit, resourceDefaults } from '../../../services/resources'
import { limitsOf, runtimeOf } from '../../../services/resourceSettings'
import { executor } from '../../../services/executor'
import { hostInfo } from '../../../services/hostInfo'
import { setSleep } from '../../../services/sandboxSettings'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail } from '../../../services/audit/context'

export const openapi = {
  mcp: { name: 'set_sleep_settings' },
  summary: 'Change sleep settings',
  description: 'Changes idle_timeout and/or deep_sleep_after of an existing sandbox. A new idle_timeout recreates only the socat container (a running sandbox\'s app is unreachable for a few seconds; an asleep one stays asleep) and applies to the next request\'s Sablier session. A new deep_sleep_after applies immediately.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            idle_timeout: { type: 'string', pattern: '^([1-9][0-9]*(s|m|h|d)|0|off)$', example: '45m' },
            deep_sleep_after: { type: 'string', pattern: '^([1-9][0-9]*(m|h|d)|0|off)$', example: '14d' },
            disk: { type: 'string', example: '50g', description: 'Admin only: its disk limit. Where the server has hard limits (disk.hard in the answer) the kernel holds the sandbox to it at once, whether it runs or not; one that uses more already may use 1 GB more than it does. Elsewhere it only warns. Default SANDBOX_DISK. For a qemu sandbox it is also a hard limit: the size of the VM\'s inner Docker disk, applied when its container is next created anew (a wake from deep sleep, an image migration or a host-mount change), not on a plain wake or restart.' }
          }
        }
      }
    }
  },
  responses: {
    200: { description: 'The sandbox\'s sleep settings after the change; with disk given also disk, as in GET /sandboxes (used: the total it keeps on the host, parts: what it is made of)' },
    400: { description: 'Invalid value' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'It cannot be changed now (e.g. memory below what it uses, or it is being backed up or restored)' }
  }
}

export default audited('PATCH sandboxes/[name]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]

  let body: unknown
  try { body = await req.json() } catch { return Response.json({ error: 'Body must be a JSON object' }, { status: 400 }) }
  const b = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>
  addAuditDetail({ idle_timeout: b.idle_timeout, deep_sleep_after: b.deep_sleep_after, cpus: b.cpus, memory: b.memory, disk: b.disk })
  const wantsSleep = b.idle_timeout !== undefined || b.deep_sleep_after !== undefined
  const wantsLimits = b.cpus !== undefined || b.memory !== undefined
  const wantsDisk = b.disk !== undefined
  if (!wantsSleep && !wantsLimits && !wantsDisk) return Response.json({ error: 'nothing to change: give idle_timeout, deep_sleep_after, cpus, memory and/or disk' }, { status: 400 })
  // A user raising their own would make it mean nothing
  if (wantsDisk && p.role !== 'admin') return Response.json({ error: 'only the administrator can change the disk limit' }, { status: 403 })
  const disk = wantsDisk ? parseDiskLimit(b.disk) : null
  if (wantsDisk && disk === null) return Response.json({ error: 'disk must look like 20g, at least 1g' }, { status: 400 })
  const changes = wantsSleep ? validateSleepSettings({ idle_timeout: b.idle_timeout, deep_sleep_after: b.deep_sleep_after }) : null
  if (typeof changes === 'string') return Response.json({ error: changes }, { status: 400 })
  // The server's limits for users (SANDBOX_MAX_IDLE_TIMEOUT, SANDBOX_MAX_DEEP_SLEEP_AFTER)
  const tooLong = changes ? sleepLimitError(changes, p.role) : null
  if (tooLong) return Response.json({ error: tooLong }, { status: 400 })
  const def = resourceDefaults()
  const lim = wantsLimits ? checkLimits({ cpus: b.cpus, memory: b.memory }, p.role, { ceiling: def.ceiling, host: (await hostInfo(p, ['resources'])).resources }) : null
  if (lim && !lim.ok) return Response.json({ error: lim.error }, { status: lim.status })

  try {
    await getOwnedSandbox(p, name)
    // Limits first: a refused change (409) must leave the sleep settings of the same request alone
    const limits = lim?.ok
      ? await executor().call(p, 'sandbox.setLimits', { name, limits: { ...(lim.cpus !== undefined ? { cpus: lim.cpus } : {}), ...(lim.memory !== undefined ? { memory: lim.memory } : {}) } })
      : limitsOf(name)
    if (disk !== null) await executor().call(p, 'sandbox.setDiskLimit', { name, bytes: disk })
    const settings = changes ? await setSleep(p, name, changes) : sleepSettingsOf(name)
    // For a qemu sandbox the VM sees new CPU/memory at its next start, but a raised disk only when its container is created anew
    const notes: string[] = []
    if (runtimeOf(name) === 'qemu') {
      if (lim?.ok) notes.push('The VM sees the new limits when the sandbox next starts')
      if (disk !== null) notes.push("The VM's disk grows when its container is next created anew (a wake from deep sleep)")
    }
    return Response.json({ name, ...settings, limits, ...(disk !== null ? { disk: (await executor().call(p, 'sandbox.disk', { names: [name] }))[name] } : {}), ...(notes.length ? { note: notes.join('. ') } : {}) })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if ((err as { code?: string }).code === 'QEMU_MEMORY') return Response.json({ error: msg }, { status: 400 })
    if ((err as { code?: string }).code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423 })
    if ((err as { code?: string }).code === 'HELD' || (err as { code?: string }).code === 'VM_MEMORY') return Response.json({ error: msg }, { status: 409 })
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    if (msg.includes('Invalid sandbox name')) return Response.json({ error: msg }, { status: 400 })
    if (msg.includes('cannot be changed') || msg.startsWith('now using') || msg.startsWith('cannot check its memory use')) return Response.json({ error: msg }, { status: 409 })
    return Response.json({ error: msg }, { status: 500 })
  }
})
