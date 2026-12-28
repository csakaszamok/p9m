import { OWN_HEADER } from '../../../services/appAccess/certificate'
import { decide } from '../../../services/appAccess/decide'
import { requestAddress } from '../../../services/clientIp'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Traefik forwardAuth: may this request open this sandbox app (p9m.access)',
  tags: ['auth'],
  responses: { 200: { description: 'yes' }, 302: { description: 'sign in, or the cookie' }, 403: { description: 'the server asks for a client certificate, and none that counts came' }, 404: { description: 'not a sandbox app host' } },
}

export default audited('GET auth/app', async (req: Request): Promise<Response> => {
  const h = req.headers
  const r = await decide({ host: h.get('x-forwarded-host') ?? h.get('host') ?? '', proto: h.get('x-forwarded-proto') ?? 'https', uri: h.get('x-forwarded-uri') ?? '/', cookie: h.get('cookie') ?? '', own: h.get(OWN_HEADER), ip: requestAddress(req), authorization: h.get('authorization') })
  return new Response(r.body ?? null, { status: r.status, headers: r.headers })
})
