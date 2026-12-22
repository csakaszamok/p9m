import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { executor } from '../../../../services/executor'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: false,
  summary: 'Remove the long-lived Claude login stored in a running sandbox',
  description: 'Deletes ~/.claude/.credentials.json in its claude-code and claude containers; settings and conversations stay. It does not sign out a login that was copied: that is done in the claude.ai account. Does not wake a sleeping sandbox.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ claude_login: { stored, checked_at } }: what a check found after it; stored true when a Claude that still runs wrote it again, or a stopped container has one; claude_login null when it cannot be told' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'Not running, or it runs no Docker' },
    502: { description: 'It could not be removed' },
  },
}

export default audited('DELETE sandboxes/[name]/claude-login', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  let sandbox
  try { sandbox = await getOwnedSandbox(p, name) } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : 500 })
  }
  if (!hasDocker(name)) return noDockerResponse()
  if (sandbox.status !== 'running') return Response.json({ error: 'not running: start it first' }, { status: 409 })
  try {
    return Response.json({ claude_login: await executor().call(p, 'claudeLogin.forget', { name }) })
  } catch (err) {
    throwSignIn(err)
    return Response.json({ error: err instanceof Error ? err.message : 'error' }, { status: 502 })
  }
})
