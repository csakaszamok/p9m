import { requirePrincipal } from '../../../services/principal'
import { summaryFor } from '../../../services/summary'
import { runtimeAllowed } from '../../../services/allowedRuntimes'
import { gvisorHint } from '../../../services/configWarnings'
import { hostInfo } from '../../../services/hostInfo'
import { executor } from '../../../services/executor'
import { audited } from '../../../services/audit/audited'
import type { Caller } from '../../../services/executor/types'

export const openapi = {
  mcp: { name: 'sandbox_summary' },
  summary: 'How many sandboxes: allowed, running, asleep, in deep sleep, archived',
  description: "A user: their own, against their quota (SANDBOX_QUOTA; free = how many more they may create). The admin: the whole server, and by_owner per owner, and resources (what the host has, uses and reserves; resources.pool: the ready sandboxes of SANDBOX_POOL: { wanted, ready, filling, why?, memory, stuck: [{ name, failures, error }] }); while backups are on on the server also backups: { upkeep: { at, result, message? } | null, storage: { size: what the whole backup storage takes, in bytes, measured_at: after the last upkeep } | null, deleted: the deleted sandboxes whose backups are kept, problem }; on a Linux server whose new sandboxes do not run on gVisor, though .env names no default of its own and ALLOWED_RUNTIMES allows it, also runtime_hint: what to do. Asleep = stopped (also one that failed to start); archived = deleted sandboxes kept in the archive, not counted against the quota. storage (a user's own; the admin's in each of by_owner): what the sandboxes, images and archives take together, in bytes: { used, sandboxes, images, removed_images: of deleted sandboxes, removed_images_until?: when the last of them go, archives, limit: USER_DISK, null for none, at: when it was counted }; null while it is being counted for the first time. Nothing is refused above the limit yet.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ quota, total, free, running, asleep, deep_sleep, archived, storage?, by_owner? }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not with a token limited to one sandbox' },
  },
}

/** Null too where the host cannot be asked: the counts do not wait for this line. Where ALLOWED_RUNTIMES leaves gVisor
 *  out, that was chosen: only the log says so */
const runtimeHint = (p: Caller): Promise<string | null> => !runtimeAllowed('gvisor') ? Promise.resolve(null) : hostInfo(p, ['defaultRuntime', 'os', 'runtimes'])
  .then(h => gvisorHint(process.env, { defaultRuntime: h.defaultRuntime, desktop: h.os.OperatingSystem === 'Docker Desktop', runtimes: h.runtimes }), () => null)

export default audited('GET sandboxes/summary', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // A token for one sandbox sees only that one: counting the rest would leak them
  if (p.sandbox) return Response.json({ error: 'not with a token limited to one sandbox' }, { status: 403 })
  const backups = p.role === 'admin' && await executor().call(p, 'backup.config', {}) ? await executor().call(p, 'backup.overview', {}) : null
  const hint = p.role === 'admin' ? await runtimeHint(p) : null
  return Response.json({ ...(await summaryFor(p)), ...(backups ? { backups } : {}), ...(hint ? { runtime_hint: hint } : {}) })
})
