import { requirePrincipal } from '../../services/principal'
import { visibleSandboxes } from '../../services/access'
import { sleepTimesMany } from '../../services/sleepTimes'
import { sleepSettingsOf } from '../../services/sleepSettings'
import { limitsOf } from '../../services/resourceSettings'
import { executor } from '../../services/executor'
import { lockView } from '../../services/lock'
import { titleOf } from '../../services/title'
import { egressBrief } from '../../services/egress/view'
import { withPublicPorts } from '../../services/publicPorts'
import { audited } from '../../services/audit/audited'
import { wakeTimesOf } from '../../services/wakeTimes'

export const openapi = {
  mcp: { name: 'list_sandboxes' },
  summary: 'List all sandboxes',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'Array of sandbox records; title (only when it has one): what its owner calls it, for people only; apps_stale: true on a running one that did not answer just now (a busy server): its tunnel_urls are the ones it last had; backup (only while backups are on on the server): { enabled, last_success, problem, note }; locked (only when it is): { role, at, by }: once it sleeps nothing wakes it; egress (only when its outgoing traffic has rules): { mode, waiting }: waiting counts the refused addresses waiting for a decision; wake_s (only once a wake was measured): { sleep, deep_sleep }, how long its last wakes (up to 5) from sleep and from deep sleep took on average, in seconds, each only once measured; disk: { limit, used: what it keeps on the host, its volumes and its containers\' writable layers (the shared base images not counted), in bytes, null before its first measurement; parts: { volume as named in its compose file, or containers: bytes }, null before its first measurement with parts; paths: { volume: where the sandbox sees it }; measured_at; over: used is above limit; hard: { held, files, files_held }, only where the kernel holds it to its limit: the bytes at which it stops, and its number of files (used is then of now, and parts null); waits: true on such a server for one that gets its hard limit, or gets it for all its files, at its next start. Without hard the limit only warns }' },
    401: { description: 'Unauthorized' }
  }
}

export default audited('GET sandboxes', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const rows = await visibleSandboxes(p)
  const times = await sleepTimesMany(rows.map(s => s.name))
  const names = rows.map(s => s.name)
  const [usage, disk] = await Promise.all([executor().call(p, 'sandbox.usage', { names }), executor().call(p, 'sandbox.disk', { names })])
  // Backups off on the server: no field at all
  const briefs = await executor().call(p, 'backup.config', {}) ? new Map(await Promise.all(names.map(async n => [n, await executor().call(p, 'backup.brief', { name: n })] as const))) : null
  const locked = (name: string) => { const lock = lockView(name, p); return lock ? { locked: lock } : {} }
  const title = (name: string) => { const t = titleOf(name); return t ? { title: t } : {} }
  const egress = (name: string) => { const e = egressBrief(name); return e ? { egress: e } : {} }
  const wake = (name: string) => { const w = wakeTimesOf(name); return w ? { wake_s: w } : {} }
  return Response.json(rows.map(s => ({ ...withPublicPorts(s), ...title(s.name), ...locked(s.name), ...egress(s.name), ...wake(s.name), ...times.get(s.name), idle_timeout: sleepSettingsOf(s.name).idle_timeout ?? null, limits: limitsOf(s.name), disk: disk[s.name], usage: s.status === 'running' ? usage[s.name] : null, ...(briefs ? { backup: briefs.get(s.name) } : {}) })))
})
