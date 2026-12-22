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
  const why = body.no_consent === true ? { reason } : {}
  const detail = { ...why, ...what }
  // What allows it is the executor's to say
  const { via } = await executor().call(p, 'copyConsent.take', { name, ...why, ...what }).catch(err => {
    // The event of a copy that could not be recorded says what it was: what would have allowed it, as far as known here
    const would: CopyRecord['via'] = body.no_consent === true ? 'no_consent' : isAdminOwner(sandbox.owner) ? 'own' : 'consent'
    addAuditDetail({ via: would, ...detail })
    throw err
  })
  if (!via) return Response.json({ error: 'consent_required', url: `${userUrl()}/sandboxes/${encodeURIComponent(name)}/copy-consent` }, { status: 403 })
  addAuditDetail({ via, ...detail })
  return Response.json({ name, owner: sandbox.owner, via })
})
