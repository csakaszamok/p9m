/** The address a request came from, as Traefik (in front of every request) tells it; null when it does not */
export function clientIp(req: Request): string | null {
  const real = req.headers.get('x-real-ip')?.trim()
  if (real) return real
  // Traefik appends the address it saw last
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').map(s => s.trim()).filter(Boolean)
  return forwarded?.length ? forwarded[forwarded.length - 1] : null
}

/** The header server.ts puts the client's address in (a client sending its own is overwritten). */
export const CLIENT_IP_HEADER = 'x-p9m-client-ip'

/**
 * The client's address as server.ts worked it out (clientAddress in loginGuard.ts, from the connection): never an
 * X-Real-Ip or X-Forwarded-For a client sent on the published port. Null when it is not known.
 */
export function requestAddress(req: Request): string | null {
  const v = req.headers.get(CLIENT_IP_HEADER)?.trim()
  return v && v !== 'unknown' ? v : null
}
