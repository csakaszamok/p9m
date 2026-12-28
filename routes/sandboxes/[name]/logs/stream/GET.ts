import { requirePrincipal } from '../../../../../services/principal'
import { throwSignIn } from '../../../../../services/login/asCaller'
import { whileAllowed } from '../../../../../services/login/context'
import { getOwnedSandbox } from '../../../../../services/access'
import { hasDocker } from '../../../../../services/capabilities'
import { dockerAway } from '../../../../../services/filesRoute'
import { noDockerResponse } from '../../../../../services/noDocker'
import { acquireViewer, sseLogStream } from '../../../../../services/sandboxLogs'
import { executor } from '../../../../../services/executor'
import { ExecutorError } from '../../../../../services/executor/errors'
import type { LogEvent } from '../../../../../services/innerTypes'
import { audited } from '../../../../../services/audit/audited'

export const openapi = {
  // Not an MCP tool: a stream that never ends: a tool call would not return
  mcp: false,
  summary: "Follow the sandbox's app logs (Server-Sent Events)",
  description: 'The last 100 lines of every container in the sandbox, then new ones as they come. Events: `line` ({t, service, stream, line}), `status` (following | asleep | stopped | error | empty), `stopped` ({service}). Never wakes the sandbox.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'text/event-stream' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    429: { description: 'Too many log viewers for this sandbox' },
    503: { description: 'Its Docker cannot be reached just now: try again' },
  },
}

export default audited('GET sandboxes/[name]/logs/stream', async (req: Request): Promise<Response> => {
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
  const release = acquireViewer(name)
  const full = () => Response.json({ error: 'too many log viewers for this sandbox' }, { status: 429 })
  if (!release) return full()
  const gone = new AbortController()
  let events: AsyncIterable<LogEvent> | null = null
  try {
    if (sandbox.status === 'running') events = await executor().logs(p, name, { tail: 100, follow: true }, gone.signal)
  } catch (err) {
    release()
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if (err instanceof ExecutorError && err.status === 409) return full()
    return Response.json({ error: msg }, { status: dockerAway(err) ?? (msg.includes('not found') ? 404 : 500) })
  }
  const body = sseLogStream({ events, stop: () => { gone.abort(); release() }, watch: over => whileAllowed(p, over) })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } })
})
