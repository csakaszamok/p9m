import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { isAdminOwner } from '../../../../services/allowlist'
import type { CopyRecord } from '../../../../services/copyConsent'
import { executor } from '../../../../services/executor'
import { userUrl } from '../../../../services/userHost'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: false,
  summary: 'Record a copy of the sandbox and use up its owner\'s permission (admin; scripts/clone-sandbox.mjs)',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ name, owner, via }: consent, own (an admin\'s sandbox), or no_consent' },
    400: { description: 'no_consent without a reason' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not the admin; or { error: "consent_required", url }: the page the owner has to open' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('POST sandboxes/[name]/copy-claim', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the admin copies a sandbox' }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  let sandbox
  try { sandbox = await getOwnedSandbox(p, name) } catch (err) { throwSignIn(err); return Response.json({ error: `Sandbox not found: ${name}` }, { status: 404 }) }
  const body = await req.json().catch(() => ({})) as { no_consent?: unknown; reason?: unknown; what?: unknown }
  const what = typeof body.what === 'string' && body.what.trim() ? { what: body.what.trim().slice(0, 100) } : {}
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (body.no_consent === true && !reason) return Response.json({ error: 'no_consent needs a reason' }, { status: 400 })
  const via: CopyRecord['via'] = body.no_consent === true ? 'no_consent' : isAdminOwner(sandbox.owner) ? 'own' : 'consent'
  const record: CopyRecord = { at: new Date().toISOString(), by: p.sub, via, ...(via === 'no_consent' ? { reason } : {}), ...what }
  const detail = { via, reason: record.reason, what: record.what }
  const { taken } = await executor().call(p, 'copyConsent.take', { name, record, mustConsent: via === 'consent' })
    .catch(err => { addAuditDetail(detail); throw err }) // the event of a copy that could not be recorded says what it was
  if (!taken) return Response.json({ error: 'consent_required', url: `${userUrl()}/sandboxes/${encodeURIComponent(name)}/copy-consent` }, { status: 403 })
  addAuditDetail(detail)
  return Response.json({ name, owner: sandbox.owner, via })
})
