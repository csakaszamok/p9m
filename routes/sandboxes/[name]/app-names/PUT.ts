import { requirePrincipal } from '../../../../services/principal'
import { getOwnedSandbox } from '../../../../services/access'
import { listSandboxDirs } from '../../../../services/sandboxPaths'
import { allGrants, validateGrants, grantContextFor } from '../../../../services/appNames'
import { executor } from '../../../../services/executor'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'set_sandbox_app_names' },
  summary: "Grant the sandbox app names without its prefix (admin)",
  description: 'Admin only: replaces the sandbox\'s app names. A name (`aaa`) or a pattern (`aaa-*`); an app whose p9m.subdomain one covers also answers at <label>.<apps domain>, with its own access level. Refused (400, naming the entry): Purgatorium\'s own names, names ending in -tcp or -docker, anything overlapping another sandbox\'s addresses or app names. At most 20.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: { type: 'object', required: ['names'], properties: { names: { type: 'array', items: { type: 'string' }, example: ['shop', 'shop-*'] } } } } },
  },
  responses: {
    200: { description: '{ name, app_names }: the sandbox\'s app names after the change' },
    400: { description: 'An entry may not be granted (the error names it), or the body is not { names: string[] }' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not the administrator' },
    404: { description: 'Sandbox not found' },
  },
}

/** One change at a time, over all the sandboxes: the next is checked against what the one before wrote. */
let last: Promise<unknown> = Promise.resolve()
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = last.then(fn)
  last = run.catch(() => {})
  return run
}

export default audited('PUT sandboxes/[name]/app-names', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  // A name without the prefix is a server-wide address: never the owner's own call
  if (p.role !== 'admin') return Response.json({ error: 'only the administrator can grant app names' }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  let body: unknown
  try { body = await req.json() } catch { return Response.json({ error: 'Body must be a JSON object' }, { status: 400 }) }
  const names = (body as { names?: unknown })?.names
  if (!Array.isArray(names) || names.some(n => typeof n !== 'string')) return Response.json({ error: 'names must be a list of strings' }, { status: 400 })
  try { await getOwnedSandbox(p, name) } catch (err) {
    const msg = err instanceof Error ? err.message : 'error'
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
  }
  // Every sandbox's addresses, its own included: inside its own prefix, its own router answers, not the grant.
  // Checked and written in one turn: two saves at the same moment run one after the other, the second seeing the
  // first. (A sandbox created meanwhile is caught by the provider's check on every build: closed.)
  return inTurn(async () => {
    const v = validateGrants(names as string[], grantContextFor(name, listSandboxDirs().map(e => e.name), allGrants(), process.env))
    if ('error' in v) return Response.json({ error: v.error }, { status: 400 })
    addAuditDetail({ names: v.ok.join(' ') })
    await executor().call(p, 'sandbox.setAppNames', { name, grants: v.ok })
    return Response.json({ name, app_names: v.ok })
  })
})
