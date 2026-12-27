import { mayAskReady } from '../../../services/appAccess/certificate'
import { appReady } from '../../../services/appReady'
import { audited } from '../../../services/audit/audited'

// Public, like the waiting page that asks it from the sandbox's own host: only whether an app answers yet
export default audited('GET wake/ready', async (req: Request): Promise<Response> => {
  const asked = new URL(req.url).searchParams, host = asked.get('host')
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  if (!host) return Response.json({ error: 'Give a host' }, { status: 400, headers })
  // While the server asks for certificates: only the waiting page of somebody who has one
  if (!mayAskReady(host, asked.get('key'))) return Response.json({ error: 'This server asks for a certificate' }, { status: 403, headers })
  return Response.json(await appReady(host), { headers })
})
