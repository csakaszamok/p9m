import { requirePrincipal } from '../../../services/principal'
import { MAX_SSH_KEY, parsePublicKey } from '../../../services/sshKeyFormat'
import { startSession, SESSION_TTL_MS } from '../../../services/desktopSessions'
import { userUrl } from '../../../services/userHost'
import { CLAUDE_CODE_SUBDOMAIN } from '../../../services/claudeCodeName'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  // The Claude desktop app's menu item (p9m-desktop.ps1 session), with its creator token
  mcp: false,
  summary: 'Start a Claude desktop session request: the user picks a sandbox (or a new one) in the browser',
  tags: ['desktop'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['ssh_key'], properties: { ssh_key: { type: 'string', description: "The menu item's SSH public key: it gets into the chosen sandbox's claude-code container" } } } } },
  },
  responses: {
    201: { description: '{ id, url, expires_in }: open url in the browser (the token\'s owner picks there), poll GET /desktop/sessions/{id} with the same token' },
    400: { description: 'The body is not JSON, or ssh_key is missing, over 8192 bytes or not a public key' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not a creator token (the Claude desktop app\'s)' },
    503: { description: 'Too many pending requests' },
  },
}

const headers = { 'Cache-Control': 'no-store' }

export default audited('POST desktop/sessions', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!p.creator || !p.tokenId) return Response.json({ error: "only the Claude desktop app's token starts a session request" }, { status: 403, headers })
  let body: unknown
  try { body = await req.json() } catch { return Response.json({ error: 'the body is not JSON' }, { status: 400, headers }) }
  const { ssh_key } = (body && typeof body === 'object' ? body : {}) as { ssh_key?: unknown }
  if (typeof ssh_key !== 'string') return Response.json({ error: 'ssh_key is required: the public key of the menu item', claude_code_subdomain: CLAUDE_CODE_SUBDOMAIN }, { status: 400, headers })
  if (Buffer.byteLength(ssh_key) > MAX_SSH_KEY) return Response.json({ error: `ssh_key: longer than ${MAX_SSH_KEY} bytes` }, { status: 400, headers })
  const parsed = parsePublicKey(ssh_key)
  if ('error' in parsed) return Response.json({ error: `ssh_key: ${parsed.error}` }, { status: 400, headers })
  let id: string
  try { id = startSession({ tokenId: p.tokenId, owner: p.sub, key: ssh_key.trim() }).id } catch {
    return Response.json({ error: 'too many pending session requests, try again in a few minutes' }, { status: 503, headers })
  }
  return Response.json({ id, url: `${userUrl()}/desktop/choose?id=${id}`, expires_in: SESSION_TTL_MS / 1000 }, { status: 201, headers })
})
