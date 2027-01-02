import { requirePrincipal } from '../../services/principal'
import { offeredTemplates } from '../../services/templateLoader'
import { templateMissing } from '../../services/templateArch'
import { defaultTemplateName } from '../../services/defaultTemplate'
import { audited } from '../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_templates' },
  summary: 'List the templates (what runs inside a sandbox)',
  tags: ['templates'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'The templates; default is the one used when a create request names none; missing says why a template cannot be used on this host (a create with it is refused), null when it can. Not those that need a host folder (workspace), nor the hidden ones (starter) unless DEFAULT_TEMPLATE names one',
      content: {
        'application/json': {
          schema: {
            type: 'array',
            items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, default: { type: 'boolean' }, missing: { type: 'string', nullable: true } } }
          }
        }
      }
    },
    401: { description: 'Unauthorized' }
  }
}

export default audited('GET templates', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const def = defaultTemplateName()
  return Response.json(await Promise.all(offeredTemplates(def).map(async t => ({
    name: t.name, description: t.description, default: t.name === def,
    // A host that cannot be asked takes nothing off the list: a create asks again
    missing: await templateMissing(t, p).catch(() => null),
  }))))
})
