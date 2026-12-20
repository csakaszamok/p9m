import { pageSession } from '../../services/ui/layout'
import { backupsPage, signIn } from '../../services/ui/backupsPage'
import { executor, systemCaller } from '../../services/executor'
import { onAdminHost, userUrl } from '../../services/userHost'
import { audited } from '../../services/audit/audited'

/** The owners' Backups page: they have no other web UI, and no token may do this. */
export default audited('GET backups', async (req: Request): Promise<Response> => {
  const config = await executor().call(systemCaller('backup'), 'backup.config', {})
  if (!config) return new Response('Not found', { status: 404 })
  const session = pageSession(req)
  if (session?.role !== 'admin' && onAdminHost(req)) return new Response(null, { status: 303, headers: { location: `${userUrl()}/backups`, 'cache-control': 'no-store' } })
  return session ? backupsPage(req, session, config.keepDeletedMs) : signIn()
})
