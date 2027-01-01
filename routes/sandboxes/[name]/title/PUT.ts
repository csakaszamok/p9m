import { requirePrincipal } from '../../../../services/principal'
import { getOwnedMeta } from '../../../../services/access'
import { throwSignIn } from '../../../../services/login/asCaller'
import { executor } from '../../../../services/executor'
import { cleanTitle } from '../../../../services/title'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'set_sandbox_title' },
  summary: 'Give a sandbox a title: what people call it',
  description: 'Shown beside its name in the web UI, and in GET /sandboxes as title. At most 60 characters, one line, any language; not unique. Empty takes it away. Addresses, commands and the API go by the name as before, and nothing restarts.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['title'], properties: { title: { type: 'string', example: 'Webshop, test' } } } } },
  },
  responses: {
    200: { description: '{ name, title }: the title after the change, empty for none' },
    400: { description: 'Not one line of at most 60 characters' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('PUT sandboxes/[name]/title', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    await getOwnedMeta(p, name)
    const body = await req.json().catch(() => null) as { title?: unknown } | null
    const t = typeof body?.title === 'string' ? cleanTitle(body.title) : { error: 'Body must be { "title": "…" } (empty for none)' }
    if ('error' in t) return Response.json({ error: t.error }, { status: 400 })
    addAuditDetail({ title: t.title })
    return Response.json({ name, title: (await executor().call(p, 'sandbox.setTitle', { name, title: t.title })).title })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
  }
})
