import { accessOfHost, type HostAccess } from './hosts'
import { issueTicket, ROUTE_COOKIE_S } from './sign'
import { LANDING } from './decide'
import { publicHost, publicScheme } from '../publicPorts'
import { getOwnedSandbox } from '../access'
import { throwSignIn } from '../login/asCaller'
import type { Principal } from '../principal'

/**
 * POST /sandboxes/:name/app-ticket: a one-time landing URL into one of the caller's own sandbox's non-public apps,
 * for an agent, a script or CI. The ticket is the browser sign-in's (single-use, 60 s); its cookie lasts 1 h. The
 * viewer is always the sandbox's owner, and only its owner may ask, the admin included: a token already writes the
 * sandbox's files and runs its containers, so this gives it nothing more. The proxy never sees the token.
 * asked: when the login service said who p is (ms). The ticket counts from then: "Sign everyone out" while the request
 * waited ends it too.
 */
export interface TicketDeps {
  access: (host: string) => Promise<HostAccess | null>
  owned: (p: Principal, name: string) => Promise<{ owner: string }>
  log: (line: string) => void
}
const defaults: TicketDeps = {
  access: h => accessOfHost(h),
  owned: (p, name) => getOwnedSandbox(p, name),
  log: line => console.log(line),
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

/** "host" or "https://host/path?query" → the host (lower case, no port) and the path with its query */
function parseApp(app: unknown): { host: string; path: string } | null {
  if (typeof app !== 'string' || !app.trim()) return null
  const t = app.trim()
  let u: URL
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`) } catch { return null }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const host = u.hostname.toLowerCase()
  return HOST.test(host) ? { host, path: `${u.pathname}${u.search}` } : null
}

export async function appTicket(p: Principal, name: string, app: unknown, asked: number, deps: Partial<TicketDeps> = {}):
  Promise<{ status: number; body: object }> {
  const d = { ...defaults, ...deps }
  const notFound = { status: 404, body: { error: `Sandbox not found: ${name}` } }
  // A token limited to one sandbox: that one only (getOwnedSandbox checks it too; this does not rely on it)
  if (p.sandbox && p.sandbox !== name) return notFound
  let owner: string
  try { owner = (await d.owned(p, name)).owner } catch (err) { throwSignIn(err); return notFound }
  // Only the owner, even the admin: the ticket opens the app as its owner
  if (owner !== p.sub) return notFound
  const target = parseApp(app)
  if (!target) return { status: 400, body: { error: 'app: an app address of this sandbox, e.g. https://shop-web.example.com/' } }
  const a = await d.access(target.host)
  if (!a || a.sandbox !== name) return { status: 404, body: { error: `not an app of ${name}: ${target.host}` } }
  if (a.access === 'public') return { status: 404, body: { error: 'a public app needs no ticket' } }
  if (a.access === 'certificate') return { status: 404, body: { error: 'this app opens with a client certificate, not with a ticket' } }
  const ticket = issueTicket(target.host, { sub: owner, role: p.role }, asked, ROUTE_COOKIE_S)
  // Over Purgatorium's own scheme, as /auth/app/start
  const scheme = publicScheme()
  const url = new URL(`${scheme}://${publicHost(target.host, scheme)}${LANDING}`)
  url.searchParams.set('ticket', ticket)
  url.searchParams.set('rd', target.path || '/')
  d.log(`[app-ticket] ${p.sub} via ${p.via}${p.sandbox ? ` (limited to ${p.sandbox})` : ''}: ${name} ${target.host}`)
  return { status: 200, body: { url: url.toString(), expires_in: 60 } }
}
