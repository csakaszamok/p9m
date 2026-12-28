import type { IncomingMessage } from 'node:http'
import { INSIDE_HEADER } from './consoleTls'
import { signedIn, whyUnauthorized } from './login/context'

/**
 * In strict (services/consoleTls.ts) the console's address answers from inside too, without a certificate, as the
 * sandboxes' programs have none: the API alone, to a token that counts there, and never the console. The header only
 * takes away, so it does not matter who else sends it.
 */
export function takeInside(req: IncomingMessage): boolean {
  const inside = req.headers[INSIDE_HEADER] !== undefined
  delete req.headers[INSIDE_HEADER]
  // Traefik took it off already; a session never counts there
  if (inside) delete req.headers.cookie
  return inside
}

/** docker login asks there with a password, which the route itself checks */
const REGISTRY_TOKEN = '/v2/auth'

/** Within the request's context, before its route: null when it may go on */
export function insideRefusal(path: string): { status: number; error: string } | null {
  return path === REGISTRY_TOKEN || signedIn() ? null : { status: 401, error: whyUnauthorized() }
}

/** A page, whatever it says: the console is not there */
export const isPage = (contentType: string | null): boolean => /^\s*text\/html\b/i.test(contentType ?? '')
