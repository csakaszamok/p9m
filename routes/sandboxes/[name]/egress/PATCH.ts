import { changeGateway, setMode } from '../../../../services/egress/actions'
import { egressView } from '../../../../services/egress/view'
import { bodyOf, egressRoute } from '../../../../services/egress/route'
import { audited } from '../../../../services/audit/audited'
import { setAuditAction } from '../../../../services/audit/context'

export const openapi = {
  mcp: false,
  summary: "Set a sandbox's outgoing mode and base list, or take it off its gateway (its owner or the admin, signed in in the web UI)",
  description: 'Body: {mode?: block | monitor, base_list?: true | false, private_open?: true | false}. Monitor by an owner only while the admin lets owners; private_open only by an admin and only in monitor mode; switching to block ends it. Or {gateway: false | true} alone, only by an admin: No gateway (nothing it sends out is filtered) or back behind its gateway; its containers are made anew (running programs stop), its rules are kept. Only from a browser session: no token can, ADMIN_TOKEN included.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'The sandbox egress view, as GET gives it; warning: the change is saved, but the gateway could not be told yet' },
    400: { description: 'Not a valid change' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session, or only an admin may' },
    404: { description: 'Sandbox not found' },
    409: { description: "The sandbox's outgoing traffic is not filtered; gateway: not now (held, locked, busy, or the firewall is off here)" },
    500: { description: 'gateway: Docker refused the new containers; the sandbox was put back as it was (or is, at the next start)' },
    503: { description: 'The outgoing traffic settings are damaged: nothing can be changed until the admin saves them' },
  },
}

export default audited('PATCH sandboxes/[name]/egress', async (req: Request): Promise<Response> => {
  // {gateway} is an event of its own, refused ones too (a token is refused before the body is read below)
  const asked = await bodyOf(req.clone()).catch(() => null)
  const gateway = asked !== null && Object.hasOwn(asked, 'gateway')
  if (gateway) setAuditAction('egress.gateway')
  return egressRoute(req, 'session', async (name, p, runtime) => {
    const body = await bodyOf(req)
    if (gateway) {
      await changeGateway(name, p, body)
      return Response.json(egressView(name, runtime, p))
    }
    const warning = await setMode(name, p, body)
    return Response.json({ ...egressView(name, runtime, p), ...(warning ? { warning } : {}) })
  })
})
