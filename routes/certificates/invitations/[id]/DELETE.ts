import { requirePrincipal } from '../../../../services/principal'
import { asCaller } from '../../../../services/login/asCaller'
import { syncConsoleTls } from '../../../../services/consoleTls'
import { login } from '../../../../services/login/index'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../../services/audit/context'

export const openapi = { mcp: false, summary: "Cancel an invitation link that is still open (admin: anyone's). Not with a personal access token", tags: ['certificates'], security: [{ bearerAuth: [] }] }

export default audited('DELETE certificates/invitations/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot cancel an invitation: sign in in the browser' }, { status: 403 })
  const id = new URL(req.url).pathname.split('/')[3]
  const r = await asCaller(p, proof => login().call('invitations.cancel', { proof, id }), 'certificates')
  if (r instanceof Response) return r
  if (!r) return Response.json({ error: 'No such open invitation: it was used already, cancelled, or is over' }, { status: 404 })
  // Its way in is over, when it was the last
  await syncConsoleTls().catch(err => console.error('[tls] dynamic/console.yml:', err instanceof Error ? err.message : err))
  setAuditTarget({ kind: 'certificate-invitation', name: id, owner: r.owner })
  addAuditDetail({ name: r.name })
  return Response.json({ cancelled: id })
})
