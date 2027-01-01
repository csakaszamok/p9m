import { getOwnedSandbox } from '../access'
import { throwSignIn } from '../login/asCaller'
import { requirePrincipal, type Principal } from '../principal'
import { EgressError } from './rules'

/** A sandbox route's body: 64 KB holds 200 entries of the longest names; the settings, two lists of 1000, 1 MB */
export const BODY_MAX = 64 * 1024
export const SETTINGS_BODY_MAX = 1024 * 1024

export const SESSION_ONLY = 'Change outgoing traffic in Purgatorium, signed in: no token can, ADMIN_TOKEN included'

export function errorResponse(err: unknown): Response {
  throwSignIn(err)
  if (err instanceof EgressError) return Response.json({ error: err.message, ...err.extra }, { status: err.status })
  const msg = err instanceof Error ? err.message : 'error'
  return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
}

/** The request's JSON object, at most max bytes; 400 or 413 otherwise. */
export async function bodyOf(req: Request, max = BODY_MAX): Promise<Record<string, unknown>> {
  const raw = await req.text()
  if (Buffer.byteLength(raw) > max) throw new EgressError(413, `The body is over ${max} bytes`)
  let x: unknown
  try { x = JSON.parse(raw) } catch { throw new EgressError(400, 'Body must be a JSON object') }
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new EgressError(400, 'Body must be a JSON object')
  return x as Record<string, unknown>
}

/**
 * A sandbox's egress route. 'open' (read, ask): sessions and tokens, so MCP too; 'session' (allow, refuse, remove,
 * mode): a browser session only, the owner's or an admin's, never a token. Someone else's sandbox is as a missing one.
 */
export async function egressRoute(req: Request, who: 'open' | 'session', run: (name: string, p: Principal, runtime: string) => Response | Promise<Response>): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (who === 'session' && p.via !== 'session') return Response.json({ error: SESSION_ONLY }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    const sandbox = await getOwnedSandbox(p, name)
    return await run(name, p, sandbox.runtime ?? '')
  } catch (err) {
    return errorResponse(err)
  }
}

/** The admin's routes (Settings → Outgoing traffic): the admin's browser session only. */
export async function adminRoute(req: Request, run: (p: Principal) => Response | Promise<Response>): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via !== 'session' || p.role !== 'admin') return Response.json({ error: 'Only the admin, signed in in Purgatorium' }, { status: 403 })
  try {
    return await run(p)
  } catch (err) {
    return errorResponse(err)
  }
}
