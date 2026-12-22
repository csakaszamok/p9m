import { recordSignOutAll } from '../../../services/appAccess/signouts'
import { audited } from '../../../services/audit/audited'
import { cookieHeader, SESSION_COOKIE } from '../../../services/cookies'
import { ExecutorError } from '../../../services/executor/errors'
import { proofFor } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { ProofRefused } from '../../../services/login/ops'
import { requirePrincipal } from '../../../services/principal'

export const openapi = {
  // Not an MCP tool: a person decides it, in the browser
  mcp: false,
  summary: 'Sign everyone out (admin, in the browser): all sessions of Purgatorium, the Hub and the apps made until now, your own too; access tokens keep working',
  tags: ['users'],
  responses: { 200: { description: '{ at }: when, in ms' }, 401: { description: 'Not signed in (any more)' }, 403: { description: "Only the administrator, signed in with a browser, from Purgatorium's own pages" } },
}

const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 })

export default audited('POST users/sign-out-all', async (req: Request): Promise<Response> => {
  // A session's request from another site is refused in here
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.role !== 'admin') return Response.json({ error: 'Only the administrator' }, { status: 403 })
  if (p.via !== 'session') return Response.json({ error: 'Only when signed in with a browser, not with a token' }, { status: 403 })
  let proof: string
  try { proof = await proofFor(p) } catch (err) {
    if (err instanceof ExecutorError && err.status === 401) return unauthorized()
    throw err
  }
  let done: { at: number } | null
  try {
    done = await login().call('signOutAll', { proof })
  } catch (err) {
    // Signed out meanwhile
    if (err instanceof ProofRefused) return unauthorized()
    // It may be done, with only the answer lost: the admin could not ask again, and the apps' sign-ins would go on
    recordSignOutAll(Date.now())
    throw err
  }
  if (!done) return Response.json({ error: 'Only the administrator' }, { status: 403 })
  recordSignOutAll(done.at)
  return Response.json({ at: done.at }, { headers: { 'set-cookie': cookieHeader(SESSION_COOKIE, '', 0) } })
})
