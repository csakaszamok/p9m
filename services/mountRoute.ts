import { getOwnedSandbox } from './access'
import { throwSignIn } from './login/asCaller'
import { MountError, type HostMount } from './hostMounts'
import type { Principal } from './principal'

/** Adding or removing a host mount (routes/sandboxes/[name]/mounts): the admin only, on a sandbox that exists. */
export async function mountRoute(req: Request, p: Principal, change: (name: string, status: string) => Promise<{ mounts: HostMount[]; also_removed?: HostMount[]; deep_sleep?: true; not_moved?: string }>): Promise<Response> {
  // A mount hands a host folder to the sandbox's owner: never their own call
  if (p.role !== 'admin') return Response.json({ error: 'only the administrator can mount host folders' }, { status: 403 })
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    const sandbox = await getOwnedSandbox(p, name)
    return Response.json({ name, ...await change(name, sandbox.status) })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if (err instanceof MountError) return Response.json({ error: msg }, { status: err.status })
    if ((err as { code?: string }).code === 'LOCKED') return Response.json({ error: msg, reason: 'locked' }, { status: 423 })
    if ((err as { code?: string }).code === 'HELD') return Response.json({ error: msg }, { status: 409 })
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    if (msg.includes('Invalid sandbox name')) return Response.json({ error: msg }, { status: 400 })
    return Response.json({ error: msg }, { status: 500 })
  }
}
