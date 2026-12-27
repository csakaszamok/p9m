import { whyUnauthorized } from './login/context'
import { getPrincipal } from './principal'

export function isAdmin(req: Request): boolean {
  return getPrincipal(req)?.via === 'admin-token'
}

export function adminGuard(req: Request): Response | null {
  if (isAdmin(req)) return null
  return Response.json({ error: whyUnauthorized() }, { status: 401 })
}
