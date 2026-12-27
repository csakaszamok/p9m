import { whyUnauthorized } from './login/context'
import { getPrincipal, scopedTokenAllows, type Principal } from './principal'
import { NAME_REFUSED } from './sandboxCreate'

/**
 * Purgatorium as an MCP server, at /mcp (Streamable HTTP), from the base image's mcp-core: every API route is a tool.
 * Each tool call runs the route itself with the caller's Authorization header, so a tool can do exactly what
 * the same token can do on the REST API (a token limited to one sandbox stays limited to it).
 */

export interface McpRoute { method: string; path: string; openapi: Record<string, unknown> }

/** API routes only: those with an OpenAPI summary (not the pages, login, wake or registry auth), unless `mcp: false`. */
export function mcpInclude(r: McpRoute): boolean {
  return typeof r.openapi.summary === 'string' && r.openapi.mcp !== false
}

/** Who calls /mcp: only a token (an access token or ADMIN_TOKEN), else a 401. The tools get only the Authorization
 * header, not the session cookie, so a browser session could list the tools but not call one. */
export function mcpCaller(req: Request): Principal | Response {
  const p = getPrincipal(req)
  if (p && p.via !== 'session' && !p.creator) return p
  const why = whyUnauthorized()
  return Response.json({ error: why === 'Unauthorized' ? `${why}: send an access token (Authorization: Bearer p9m_…)` : why }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
}

/** The tools this caller sees: a token limited to one sandbox only those it may call (the REST API's own list,
 * with that sandbox in the path), so its agent is not offered tools that would answer 403. */
export function mcpToolsFor(p: Principal): (r: McpRoute) => boolean {
  return r => mcpInclude(r) && (!p.sandbox || scopedTokenAllows(r.method, r.path.replace(/\{[^}]+\}/g, p.sandbox)))
}

/** mcp-core sends a route only the arguments its schema names, so create_sandbox's name would be dropped without a word:
 * a call that has one is answered here as the route would refuse it, and nothing of its request runs. */
export async function namedCreateRefusal(req: Request): Promise<Response | null> {
  if (req.method !== 'POST') return null
  const body: unknown = await req.clone().json().catch(() => null)
  const named = (m: unknown): Record<string, unknown> | null => {
    const { method, params } = (m ?? {}) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } }
    const args = params?.arguments
    return method === 'tools/call' && params?.name === 'create_sandbox' && typeof args === 'object' && args !== null && 'name' in args ? args as Record<string, unknown> : null
  }
  // The route refuses it, as over REST, and so writes it to the audit log
  const refuse = async (args: Record<string, unknown>): Promise<string> => {
    const { default: create } = await import('../routes/sandboxes/POST')
    const authorization = req.headers.get('authorization')
    const res = await create(new Request(new URL('/sandboxes', req.url), { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: JSON.stringify(args) }))
    return `HTTP ${res.status}: ${await res.text()}`
  }
  if (Array.isArray(body)) {
    const all = body.map(named).filter(a => a !== null)
    if (!all.length) return null
    for (const args of all) await refuse(args)
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32602, message: `create_sandbox: ${NAME_REFUSED}` } })
  }
  const args = named(body)
  if (!args) return null
  return Response.json({ jsonrpc: '2.0', id: (body as { id?: unknown }).id ?? null, result: { content: [{ type: 'text', text: await refuse(args) }], isError: true } })
}

/** mcp-core behind that refusal: what has a name never reaches it (it would drop the name and create) */
export function refusingNames(handler: (req: Request) => Response | Promise<Response>): (req: Request) => Promise<Response> {
  return async req => await namedCreateRefusal(req) ?? handler(req)
}
