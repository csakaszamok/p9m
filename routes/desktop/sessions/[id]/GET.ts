import { requirePrincipal } from '../../../../services/principal'
import { sessionById } from '../../../../services/desktopSessions'
import { claudeCodeInfo } from '../../../../services/claudeCode'
import { rawNameOf } from '../../../../services/naming'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Poll a Claude desktop session request (only with the token that started it)',
  tags: ['desktop'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ status: pending | preparing | ready | failed }; ready adds sandbox (its full name), name (as the user knows it) and claude_code { address, user, host_keys }; failed adds error' },
    401: { description: 'Unauthorized' },
    404: { description: 'Unknown, or started by another token' },
    410: { description: '{ status: expired }' },
  },
}

const headers = { 'Cache-Control': 'no-store' }

export default audited('GET desktop/sessions/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[3] ?? ''
  const s = id ? sessionById(id) : null
  // Another token's request is reported exactly like a missing one
  if (!s || !p.tokenId || s.tokenId !== p.tokenId) return Response.json({ error: 'Session request not found' }, { status: 404, headers })
  if (s.status === 'expired') return Response.json({ status: 'expired' }, { status: 410, headers })
  if (s.status === 'failed') return Response.json({ status: 'failed', error: s.error ?? 'failed' }, { headers })
  if (s.status === 'ready' && s.sandbox) {
    const info = claudeCodeInfo(s.sandbox)
    if (info) return Response.json({ status: 'ready', sandbox: s.sandbox, name: rawNameOf(s.sandbox) ?? s.sandbox, claude_code: info }, { headers })
    return Response.json({ status: 'failed', error: 'the claude-code container has no host key' }, { headers })
  }
  return Response.json({ status: s.status }, { headers })
})
