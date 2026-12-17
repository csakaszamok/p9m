import { requirePrincipal } from '../../../../services/principal'
import { backupConfig } from '../../../../services/backup/config'
import { askBackup } from '../../../../services/backup/requests'
import { refusedAnswer } from '../../../../services/backup/view'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Back up a sandbox now (the admin, or its owner signed in in the web UI)',
  description: 'Uploads, then stops the sandbox for the rest, whatever the time and BACKUP_MIN_INTERVAL; one at a time per sandbox. A token cannot.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    202: { description: '{ name }: it waits for its turn; GET /sandboxes/:name/backups tells how it went' },
    400: { description: 'Its backups were never turned on' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not for this caller' },
    404: { description: 'Sandbox not found, or backups are off on the server' },
    409: { description: 'It is being backed up, restored or deleted already' },
  },
}

export default audited('POST sandboxes/[name]/backups', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!backupConfig()) return Response.json({ error: 'Not found' }, { status: 404 })
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    askBackup({ kind: 'principal', p }, name)
    return Response.json({ name }, { status: 202 })
  } catch (err) { return refusedAnswer(err, 'POST /sandboxes/:name/backups') }
})
