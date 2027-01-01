import { titleFrom } from '../../../services/title'
import { startDevice, DEVICE_TTL_MS } from '../../../services/deviceAuth'
import { noKeysResponse } from '../../../services/dockerByCertificate'
import { userUrl } from '../../../services/userHost'
import { listTemplates } from '../../../services/templateLoader'
import { retiredRefusal } from '../../../services/retiredTemplates'
import { clientIp } from '../../../services/clientIp'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail } from '../../../services/audit/context'

export const openapi = {
  // No auth: the user approves the code in the browser (/activate); /p9m:init calls this
  mcp: false,
  summary: 'Start a device approval: a device code (secret) and a user code to approve in the browser',
  tags: ['device'],
  requestBody: {
    required: false,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            sandbox: { type: 'string', description: 'One of your sandboxes to tie to. Omit for a new one' },
            template: { type: 'string', description: 'A new sandbox from this template (GET /templates); not with sandbox. Omit for the default' },
            title: { type: 'string', description: 'What to call the sandbox when it has no title yet, such as the project folder\'s name (cut to 60 characters; left out when it cannot be one). Not for desktop' },
            desktop: { type: 'boolean', description: 'true: the Claude desktop app asks for a creator token (creates sandboxes, reaches only its own); not with template. With sandbox: it asks to open that one of your sandboxes too (POST /device/token with its previous_token and ssh_key)' },
          },
        },
      },
    },
  },
  responses: {
    200: { description: '{ device_code, user_code, verification_uri, verification_uri_complete, expires_in }: the approval page shows a confirmation code that POST /device/token takes' },
    400: { description: 'The body is not JSON, sandbox is not a name, the template is unknown, or both are given, or desktop is not true or comes with a template' },
    409: { description: 'Nobody gets in without a client certificate: no project is tied this way then (Connect a project does it), only the desktop app' },
    503: { description: 'Too many pending codes' },
  },
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/
const headers = { 'Cache-Control': 'no-store' }

export default audited('POST device/code', async (req: Request): Promise<Response> => {
  const text = await req.text()
  let body: unknown = {}
  if (text.trim()) { try { body = JSON.parse(text) } catch { return Response.json({ error: 'the body is not JSON' }, { status: 400, headers }) } }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'the body must be a JSON object' }, { status: 400, headers })
  const { sandbox, template, desktop, title } = body as { title?: unknown; sandbox?: unknown; template?: unknown; desktop?: unknown }
  addAuditDetail({ sandbox, template, desktop })
  if (desktop !== undefined && desktop !== true) return Response.json({ error: 'desktop must be true' }, { status: 400, headers })
  if (desktop && template !== undefined) return Response.json({ error: 'desktop creates its sandboxes itself: leave out template' }, { status: 400, headers })
  // It ends in Docker keys. The desktop app's in a token
  const none = desktop ? null : noKeysResponse()
  if (none) return none
  if (sandbox !== undefined && (typeof sandbox !== 'string' || !NAME.test(sandbox))) return Response.json({ error: 'sandbox must be a name: lower case letters, digits, - and _, up to 63' }, { status: 400, headers })
  if (template !== undefined && sandbox !== undefined) return Response.json({ error: 'template is for a new sandbox: leave out sandbox, or template' }, { status: 400, headers })
  // Told now, before the user signs in for nothing
  if (template !== undefined && (typeof template !== 'string' || !listTemplates().some(t => t.name === template && !t.needs_mount))) return Response.json({ error: (typeof template === 'string' && retiredRefusal(template)) || 'unknown template: GET /templates lists them' }, { status: 400, headers })
  let started
  try { started = startDevice({ title: desktop ? '' : titleFrom(title), sandbox: sandbox ?? null, template: (template as string | undefined) ?? null, desktop: desktop === true, ip: clientIp(req) }) } catch { return Response.json({ error: 'too many pending codes, try again in a few minutes' }, { status: 503, headers }) }
  const verification_uri = `${userUrl()}/activate`
  return Response.json({
    device_code: started.device_code,
    user_code: started.user_code,
    verification_uri,
    verification_uri_complete: `${verification_uri}?code=${started.user_code}`,
    expires_in: DEVICE_TTL_MS / 1000,
  }, { headers })
})
