import { getOwnedSandbox } from './access'
import { throwSignIn } from './login/asCaller'
import { LockedError, lockView } from './lock'
import { requirePrincipal, type Principal } from './principal'

/** POST and DELETE /sandboxes/:name/lock: only someone signed in. An agent has a token, and must not lift a lock. */
export async function lockRoute(req: Request, change: (name: string, p: Principal) => Promise<void>): Promise<Response> {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via !== 'session') return Response.json({ error: 'Lock and unlock it in Purgatorium, signed in' }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    await getOwnedSandbox(p, name)
    await change(name, p)
    const locked = lockView(name, p)
    return Response.json({ name, ...(locked ? { locked } : {}) })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if (err instanceof LockedError) return Response.json({ error: msg, reason: 'locked' }, { status: 403 })
    return Response.json({ error: msg }, { status: msg.includes('not found') ? 404 : msg.includes('Invalid sandbox name') ? 400 : 500 })
  }
}
