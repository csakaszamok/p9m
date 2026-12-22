import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import { readSession, getCookie, SESSION_COOKIE, publicUrl } from './session'
import { resolveToken } from './tokens'
import { subAllowed, sessionRole } from './allowlist'
import { onUserConsole, userConsoleMode } from './userHost'

export interface Principal {
  sub: string
  role: 'user' | 'admin'
  via: 'admin-token' | 'token' | 'session'
  /** Set only for a token limited to one sandbox (its full name) */
  sandbox?: string
  /** Set for every access token: which one (a token may revoke itself) */
  tokenId?: string
  /** Set only for a creator token: the full names of the sandboxes it made (and the only ones it reaches) */
  creator?: string[]
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

// What a token limited to one sandbox may call. Anything not listed is refused,
// so a route added later stays closed to these tokens until it is added here.
const SCOPED_ALLOWED: Array<[string, RegExp]> = [
  ['GET', /^\/sandboxes$/],
  ['GET', /^\/sandboxes\/[^/]+$/],
  ['PATCH', /^\/sandboxes\/[^/]+$/],
  ['POST', /^\/sandboxes\/[^/]+\/(start|stop|restart|deep-sleep|keep-awake)$/],
  // A single-use link to its .p9m folder (the Docker keys reach the disk, not the agent's model)
  ['POST', /^\/sandboxes\/[^/]+\/project-link$/],
  // A one-time way into its own non-public apps (POST /sandboxes/:name/app-ticket)
  ['POST', /^\/sandboxes\/[^/]+\/app-ticket$/],
  ['GET', /^\/sandboxes\/[^/]+\/compose$/],
  ['GET', /^\/sandboxes\/[^/]+\/logs\/stream$/],
  ['GET', /^\/sandboxes\/[^/]+\/registry$/],
  ['DELETE', /^\/sandboxes\/[^/]+\/registry\/[^/]+\/[^/]+$/],
  ['GET', /^\/me$/],
  ['GET', /^\/templates$/],
  ['GET', /^\/runtimes$/],
  ['GET', /^\/sandboxes\/[^/]+\/ssh-key$/],
  ['POST', /^\/sandboxes\/[^/]+\/ssh-key$/],
  // Its files (the Files tab, an agent over MCP)
  ['GET', /^\/sandboxes\/[^/]+\/files(\/content|\/text)?$/],
  ['DELETE', /^\/sandboxes\/[^/]+\/files$/],
  ['POST', /^\/sandboxes\/[^/]+\/files\/mkdir$/],
  ['PUT', /^\/sandboxes\/[^/]+\/files\/content$/],
  ['GET', /^\/sandboxes\/[^/]+\/volumes$/],
  // The Claude login stored in it (its Docker keys could delete the file too)
  ['DELETE', /^\/sandboxes\/[^/]+\/claude-login$/],
  // The containers in its own Docker (the Containers tab, list_sandbox_containers over MCP)
  ['GET', /^\/sandboxes\/[^/]+\/containers$/],
  // The host folders mounted into it (only the admin changes them)
  ['GET', /^\/sandboxes\/[^/]+\/mounts$/],
  // Its backups, to read (only the owner's browser session and the admin change them)
  ['GET', /^\/sandboxes\/[^/]+\/backups$/],
  // Its outgoing traffic, to read and to ask for an address (only a browser session allows one)
  ['GET', /^\/sandboxes\/[^/]+\/egress$/],
  ['POST', /^\/sandboxes\/[^/]+\/egress\/requests$/],
]

// The router prefers a static directory under routes/sandboxes/ over [name], so such a
// segment is another endpoint (e.g. a later /sandboxes/archive), not a sandbox name.
let _staticSandboxRoutes: Set<string> | undefined
function staticSandboxRoutes(): Set<string> {
  if (!_staticSandboxRoutes) {
    try {
      _staticSandboxRoutes = new Set(fs.readdirSync(path.join(process.cwd(), 'routes', 'sandboxes'), { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith('[')).map(d => d.name))
    } catch { _staticSandboxRoutes = new Set() }
  }
  return _staticSandboxRoutes
}

// What a creator token (the desktop app's) may call: create sandboxes, reach and sleep/wake/delete the ones it
// made (canAccess holds it to its list), and revoke itself. Closed like the scoped list.
const CREATOR_ALLOWED: Array<[string, RegExp]> = [
  ['POST', /^\/sandboxes$/],
  ['GET', /^\/sandboxes$/],
  ['GET', /^\/sandboxes\/[^/]+$/],
  ['DELETE', /^\/sandboxes\/[^/]+$/],
  ['POST', /^\/sandboxes\/[^/]+\/(start|stop|deep-sleep)$/],
  ['GET', /^\/me$/],
  ['DELETE', /^\/tokens\/self$/],
  // A Claude desktop session: its request, the request's poll, and the claude-code container of a sandbox on its list
  ['POST', /^\/desktop\/sessions$/],
  ['GET', /^\/desktop\/sessions\/[^/]+$/],
  ['POST', /^\/sandboxes\/[^/]+\/claude-code$/],
]

// What a user's browser session may call in the console (USER_CONSOLE=true): what the web UI's Simple view needs. Closed
// like the lists above: no tokens, SSH keys, terminal, logs, files, containers or registry. With USER_CONSOLE=advanced
// the list is not used: the session may call what the user's own access token may (requirePrincipal).
const USER_SESSION_ALLOWED: Array<[string, RegExp]> = [
  ['GET', /^\/me$/],
  ['PUT', /^\/me\/theme$/],
  // The New sandbox form
  ['GET', /^\/(templates|runtimes|sandbox-name)$/],
  ['GET', /^\/templates\/[^/]+$/],
  ['GET', /^\/sandboxes$/],
  ['POST', /^\/sandboxes$/],
  ['GET', /^\/sandboxes\/[^/]+$/],
  ['PATCH', /^\/sandboxes\/[^/]+$/],
  ['DELETE', /^\/sandboxes\/[^/]+$/],
  ['POST', /^\/sandboxes\/[^/]+\/(start|stop|deep-sleep|keep-awake)$/],
  ['POST', /^\/sandboxes\/[^/]+\/lock$/],
  ['DELETE', /^\/sandboxes\/[^/]+\/(lock|claude-login)$/],
  // A VM sandbox's ports (the App ports tab)
  ['GET', /^\/sandboxes\/[^/]+\/ports$/],
  ['PUT', /^\/sandboxes\/[^/]+\/ports$/],
  // Let your agent deploy…: the zip, and Docker access for it
  ['POST', /^\/sandboxes\/[^/]+\/(export|docker-keys)$/],
  ['GET', /^\/sandboxes\/[^/]+\/backups$/],
  ['PUT', /^\/sandboxes\/[^/]+\/backups$/],
  ['POST', /^\/sandboxes\/[^/]+\/backups(\/[^/]+\/restore)?$/],
  // The Outgoing tab: see, ask, allow, refuse and take that back, remove, the mode (requirePrincipal checks the origin)
  ['GET', /^\/sandboxes\/[^/]+\/egress$/],
  ['PATCH', /^\/sandboxes\/[^/]+\/egress$/],
  ['POST', /^\/sandboxes\/[^/]+\/egress\/(entries|refuse|requests)$/],
  ['DELETE', /^\/sandboxes\/[^/]+\/egress\/(entries|refuse)$/],
]

export function userSessionAllows(method: string, urlPath: string, staticRoutes = staticSandboxRoutes()): boolean {
  const p = urlPath.length > 1 ? urlPath.replace(/\/+$/, '') : urlPath
  const segment = p.split('/')[2]
  if (p.startsWith('/sandboxes/') && segment !== undefined && staticRoutes.has(segment)) return false
  return USER_SESSION_ALLOWED.some(([m, re]) => m === method && re.test(p))
}

export function creatorTokenAllows(method: string, urlPath: string, staticRoutes = staticSandboxRoutes()): boolean {
  const p = urlPath.length > 1 ? urlPath.replace(/\/+$/, '') : urlPath
  const segment = p.split('/')[2]
  if (p.startsWith('/sandboxes/') && segment !== undefined && staticRoutes.has(segment)) return false
  return CREATOR_ALLOWED.some(([m, re]) => m === method && re.test(p))
}

export function scopedTokenAllows(method: string, urlPath: string, staticRoutes = staticSandboxRoutes()): boolean {
  const p = urlPath.length > 1 ? urlPath.replace(/\/+$/, '') : urlPath
  const segment = p.split('/')[2]
  if (p.startsWith('/sandboxes/') && segment !== undefined && staticRoutes.has(segment)) return false
  return SCOPED_ALLOWED.some(([m, re]) => m === method && re.test(p))
}

export function getPrincipal(req: Request): Principal | null {
  const auth = req.headers.get('authorization') ?? ''
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim()
    const adminToken = process.env.ADMIN_TOKEN
    if (adminToken && isAdminToken(token, adminToken)) return { sub: 'admin', role: 'admin', via: 'admin-token' }
    const resolved = resolveToken(token)
    // Taken off OIDC_ALLOWED_DOMAINS / OIDC_ALLOWED_EMAILS: their tokens stop working at once
    if (!resolved || !subAllowed(resolved.owner, 'user')) return null
    const base = { sub: resolved.owner, role: 'user' as const, via: 'token' as const, tokenId: resolved.id }
    if (resolved.sandbox) return { ...base, sandbox: resolved.sandbox }
    return resolved.creator ? { ...base, creator: resolved.creator } : base
  }
  const session = readSession(getCookie(req, SESSION_COOKIE))
  if (!session) return null
  const role = sessionRole(session.sub, session.role)
  // A user's sign-in reaches the API only in the console, where they may use it (requirePrincipal: only what is on its
  // list); on their own address, and without USER_CONSOLE, none of it: they work with tokens
  if (role !== 'admin' && !onUserConsole(req.headers.get('host'))) return null
  return subAllowed(session.sub, role) ? { sub: session.sub, role, via: 'session' } : null
}

/** Timing-safe admin token comparison using SHA256 hashes. */
export function isAdminToken(token: string, adminToken: string): boolean {
  const tokenHash = crypto.createHash('sha256').update(token).digest()
  const adminHash = crypto.createHash('sha256').update(adminToken).digest()
  return crypto.timingSafeEqual(tokenHash, adminHash)
}

/** Origin (or Referer) host must be this request's Host or the public URL's host. */
export function sameOrigin(req: Request): boolean {
  const source = req.headers.get('origin') ?? req.headers.get('referer')
  if (!source) return false
  let host: string
  try { host = new URL(source).host } catch { return false }
  const allowed = new Set([new URL(publicUrl()).host, req.headers.get('host') ?? ''])
  return allowed.has(host)
}

/** Identity for an API route, or the error response to return. */
export function requirePrincipal(req: Request): Principal | Response {
  const principal = getPrincipal(req)
  if (!principal) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  if (principal.sandbox && !scopedTokenAllows(req.method, new URL(req.url).pathname)) {
    return Response.json({ error: `This token is limited to sandbox ${principal.sandbox}` }, { status: 403 })
  }
  if (principal.creator && !creatorTokenAllows(req.method, new URL(req.url).pathname)) {
    return Response.json({ error: 'This token only creates and manages its own sandboxes' }, { status: 403 })
  }
  // A session is sent by the browser on its own: a sandbox app on a sibling *.<domain> is same-site (SameSite=Lax lets
  // its GETs carry the cookie), and a link from anywhere navigates with it. Where the browser says where it came from,
  // only our own pages (and an address typed in) may use it, every method; without the header (an older browser) as before
  const site = req.headers.get('sec-fetch-site')
  if (principal.via === 'session' && site !== null && !['same-origin', 'none'].includes(site.trim().toLowerCase())) {
    return Response.json({ error: "Cross-site request rejected: only Purgatorium's own pages may use your sign-in" }, { status: 403 })
  }
  if (principal.via === 'session' && principal.role !== 'admin') {
    const url = new URL(req.url)
    // advanced: as the user's unscoped token, each route's own checks deciding (their own sandboxes, admin-only ones)
    const listed = userConsoleMode() === 'advanced' || userSessionAllows(req.method, url.pathname)
    // The Docker keys: never in the details, only where asked for on purpose (the zip; with advanced the project link
    // too, as for the token); POST /sandboxes leaves them out
    if (!listed || url.searchParams.has('include_keys')) {
      return Response.json({ error: 'Not in the console: use an access token' }, { status: 403 })
    }
  }
  if (principal.via === 'session' && UNSAFE_METHODS.has(req.method) && !sameOrigin(req)) {
    return Response.json({ error: 'Cross-site request rejected' }, { status: 403 })
  }
  return principal
}

export async function checkAdminLogin(user: string, password: string): Promise<boolean> {
  const expectedUser = process.env.ADMIN_USER
  const expected = process.env.ADMIN_PASSWORD
  if (!expectedUser || !expected || user !== expectedUser) return false
  if (/^\$2[aby]\$/.test(expected)) return bcrypt.compare(password, expected)
  const a = Buffer.from(password)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
