import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { claudeCodeInfo } from '../../../../services/claudeCode'
import { claudeCodeUp, errorTail } from '../../../../services/claudeCodeUp'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  // The Claude desktop app's SSH proxy, before each connection
  mcp: false,
  summary: "Make sure the sandbox's claude-code container runs (woken first if asleep): where to connect over SSH",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ claude_code: { address, user, host_keys }, note? }: note when its image could not be pulled and the container that runs goes on with the one it has: which hosts to allow' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found (or not one this token reaches)' },
    409: { description: 'Waking it is refused: at the owner\'s limit ({ error, reason, running }), or it is being backed up or restored' },
    423: { description: 'The sandbox is locked and asleep ({ error, reason: "locked" }): it is unlocked in Purgatorium, signed in' },
    500: { description: 'The container did not start: error has the last lines, and which hosts to allow when its image could not be pulled' },
  },
}

const headers = { 'Cache-Control': 'no-store' }

export default audited('POST sandboxes/[name]/claude-code', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  try { await getOwnedSandbox(p, name) } catch (err) { throwSignIn(err); return Response.json({ error: `Sandbox not found: ${name}` }, { status: 404, headers }) }
  if (!hasDocker(name)) return noDockerResponse()
  let note: string | undefined
  try {
    ({ note } = await claudeCodeUp(name, { onWoke: () => addAuditDetail({ woke: true }) }))
  } catch (err) {
    const e = err as { code?: string; refusal?: { reason: string; limit: number; running: string[] } }
    const msg = err instanceof Error ? err.message : String(err)
    if (e.code === 'LIMIT' && e.refusal) return Response.json({ error: msg, reason: e.refusal.reason, limit: e.refusal.limit, running: e.refusal.running }, { status: 409, headers })
    if (e.code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423, headers })
    if (e.code === 'HELD') return Response.json({ error: msg }, { status: 409, headers })
    const tail = errorTail(err)
    console.error(`[claude-code] ${name} did not start: ${tail}`)
    return Response.json({ error: tail }, { status: 500, headers })
  }
  const info = claudeCodeInfo(name)
  if (!info) return Response.json({ error: 'the claude-code container has no host key' }, { status: 500, headers })
  return Response.json({ claude_code: info, ...(note ? { note } : {}) }, { headers })
})
