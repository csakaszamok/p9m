import { requirePrincipal } from '../../../../services/principal'
import { backupConfig } from '../../../../services/backup/config'
import { backupView, refusedAnswer } from '../../../../services/backup/view'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'get_sandbox_backups' },
  summary: "A sandbox's backups: on or off, when, how the last one went, and the backups it has",
  description: "Read only: only the owner, signed in in the browser (the Backups page of the users' address, or the web UI where users may use it), and the admin change backups or restore one. Times are ISO; text: the same in words. can: what the caller may do with it now. 404 when backups are off on the server.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ enabled, schedule: { cron, time_zone, text } | null, last_success, problem, doing, being_made, warnings, notes, last: { at, result, message?, text } | null, backups: [{ id, at, stopped_ms, safety_until?, size: its data in bytes, as a restore brings it back, added: what it added to the storage, packed (both null when restic did not say), note }], stored: about what its backups take in the storage, the sum of their added (data shared with other backups counts once, where it was first uploaded; null when unknown), last_restore: { at, result, as?, backup_at?, message?, text } | null, restore_failed: its last restore did not finish, can: { enable, disable, back_up_now, restore_in_place, restore_as_new } }' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found, or backups are off on the server' },
  },
}

export default audited('GET sandboxes/[name]/backups', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // Off on the server: as if there were no such route
  const config = backupConfig()
  if (!config) return Response.json({ error: 'Not found' }, { status: 404 })
  const name = new URL(req.url).pathname.split('/')[2]
  try { return Response.json(backupView({ kind: 'principal', p }, name, config)) } catch (err) { return refusedAnswer(err, 'GET /sandboxes/:name/backups') }
})
