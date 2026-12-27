import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { sandboxService } from '../../../../services/sandbox'
import { dockerAccessState, dockerHostName } from '../../../../services/dockerAccess'
import { otherHttpsPort } from '../../../../services/publicPorts'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'rotate_docker_keys' },
  summary: 'New Docker access certificates (enable / rotate)',
  description: "New CA, server and client certificates for the sandbox's Docker API (they carry <raw>-docker.<domain>); earlier exports stop working. Restarts the sandbox.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ name, docker_access: { host, port, state } }, port only where it is not 443' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not with a token limited to one sandbox' },
    404: { description: 'Sandbox not found' },
    409: { description: 'The sandbox is being backed up or restored' },
    423: { description: 'The sandbox is locked and asleep ({ error, reason: "locked" }): it is unlocked in Purgatorium, signed in' },
  },
}

export default audited('POST sandboxes/[name]/docker-keys', async (req: Request): Promise<Response> => {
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
  // A token limited to a sandbox could otherwise hand itself new keys
  if (p.sandbox) return Response.json({ error: 'not with a token limited to one sandbox' }, { status: 403 })
  try {
    // A sandbox in deep sleep has no containers to restart: the new certificates load when it wakes
    await sandboxService.rotateDockerKeys(p, name, sandbox.status !== 'deep_sleep')
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : String(err)
    if ((err as { code?: string }).code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423 })
    if ((err as { code?: string }).code === 'HELD') return Response.json({ error: msg }, { status: 409 })
    return Response.json({ error: `new certificates are in place, but the restart failed (${msg}): restart the sandbox` }, { status: 500 })
  }
  return Response.json({ name, docker_access: { host: dockerHostName(name), ...otherHttpsPort(), state: dockerAccessState(name) } })
})
