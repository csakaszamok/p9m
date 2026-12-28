import { invitationCode, invitationOver, secretJson } from '../../services/certificateRequest'
import { isAdminOwner } from '../../services/allowlist'
import { given, TOO_MANY } from '../../services/invite/answer'
import { login } from '../../services/login/index'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../services/audit/context'

/**
 * Gives the certificate of an invitation link, once. Nobody is signed in here, and with the switch on the browser has no
 * certificate yet: the code is all it takes. Never on a GET, so that a chat program's preview of the link uses nothing up.
 */
export default audited('POST invite', async (req: Request): Promise<Response> => {
  const code = await invitationCode(req)
  const r = code === null ? null : await login().call('invitations.use', { code })
  if (!r) return invitationOver()
  if ('error' in r) return secretJson({ error: TOO_MANY }, r.status)
  setAuditActor({ sub: r.info.owner, role: isAdminOwner(r.info.owner) ? 'admin' : 'user', via: 'one-time' })
  setAuditTarget({ kind: 'certificate', name: r.info.id, owner: r.info.owner })
  addAuditDetail({ name: r.info.name, ...(r.info.sandbox ? { sandbox: r.info.sandbox } : {}), ...(r.info.program ? { program: true } : {}), expires_at: r.info.expires_at, invitation: true })
  return secretJson(given(r), 201)
})
