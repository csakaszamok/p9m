import { requirePrincipal } from '../../services/principal'
import { visibleSandboxes } from '../../services/access'
import { sleepTimesMany } from '../../services/sleepTimes'
import { sleepSettingsOf } from '../../services/sleepSettings'
import { limitsOf } from '../../services/resourceSettings'
import { usageOf } from '../../services/usageSampler'
import { diskOf } from '../../services/diskUsage'
import { backupConfig } from '../../services/backup/config'
import { backupBrief, saidFor } from '../../services/backup/view'
import { lockView } from '../../services/lock'
import { audited } from '../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_sandboxes' },
  summary: 'List all sandboxes',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'Array of sandbox records; apps_stale: true on a running one that did not answer just now (a busy server): its tunnel_urls are the ones it last had; backup (only while backups are on on the server): { enabled, last_success, problem, note }; locked (only when it is): { role, at, by }: once it sleeps nothing wakes it' },
    401: { description: 'Unauthorized' }
  }
}

export default audited('GET sandboxes', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const rows = await visibleSandboxes(p)
  const times = await sleepTimesMany(rows.map(s => s.name))
  // Backups off on the server: no field at all
  const config = backupConfig(), said = config && saidFor(p, config)
  const locked = (name: string) => { const lock = lockView(name, p); return lock ? { locked: lock } : {} }
  return Response.json(rows.map(s => ({ ...s, ...locked(s.name), ...times.get(s.name), idle_timeout: sleepSettingsOf(s.name).idle_timeout ?? null, limits: limitsOf(s.name), disk: diskOf(s.name), usage: s.status === 'running' ? usageOf(s.name) : null, ...(said ? { backup: backupBrief(s.name, said) } : {}) })))
})
