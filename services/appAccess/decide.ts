import { accessOfHost, type HostAccess } from './hosts'
import { mayOpen, type Access } from './level'
import { hubEnabled, hubUrl } from '../hub/config'
import { publicHost } from '../publicPorts'
import { userUrl } from '../userHost'
import { APP_COOKIE, redeemTicket, readAppCookie, appCookieValue, appCookieHeader } from './sign'
import { signedOutAt } from './signouts'
import { isAdminOwner, sessionRole } from '../allowlist'
import { isOwnRequest, NOT_ASKED, visitorsCertificate, type VisitorsCertificate } from './certificate'
import { callingSandbox } from '../callingSandbox'
import { registryHost } from '../uiHost'
import { APP_ASKS, CERTIFICATE_HEADERS, certificatePage } from '../ui/certificatePage'

/**
 * May this request open this sandbox app (p9m.access)? Traefik's forwardAuth asks for every request to a sandbox
 * whose apps are not all public, or to any while the server asks for a certificate, and /wake asks before waking one. Every redirect is absolute: Traefik resolves a
 * relative Location against the auth server's address. Every 200 sends Cookie and X-P9m-User: Traefik removes from
 * the request a header of authResponseHeaders that the answer leaves out.
 */
export interface DecideDeps { sandbox: (ip: string | null) => Promise<string | null>; access: (host: string) => Promise<HostAccess | null>; certificate: (needed?: boolean) => Promise<VisitorsCertificate>; env: NodeJS.ProcessEnv }
const defaults: DecideDeps = { sandbox: callingSandbox, access: h => accessOfHost(h), certificate: visitorsCertificate, env: process.env }
export const LANDING = '/__p9m/auth'

// Signing in for an app is the users' (USER_HOST when on); for an invited app, the Hub's (its people sign in there)
export const startUrl = (target: string, env: NodeJS.ProcessEnv = process.env, access?: Access) =>
  `${access === 'invited' && hubEnabled(env) ? hubUrl(env) : userUrl(env)}/auth/app/start?rd=${encodeURIComponent(target)}`

/** An app's address as it goes to the browser: always on Purgatorium's own port for its scheme (none for 80 and 443) */
export function appAddress(target: URL, env: NodeJS.ProcessEnv = process.env): string {
  const url = new URL(target)
  // First, as a host without a port leaves the port as it is
  url.port = ''
  url.host = publicHost(target.hostname, target.protocol === 'https:' ? 'https' : 'http', env)
  return url.toString()
}

export function withoutAppCookie(cookie: string): string {
  return cookie.split(';').map(c => c.trim()).filter(c => c && !c.startsWith(`${APP_COOKIE}=`)).join('; ')
}
/** Every __p9m_app sent: a sibling app can set a junk one for the whole domain, which the browser sends first */
const cookieValues = (cookie: string) => cookie.split(';').map(c => c.trim()).filter(c => c.startsWith(`${APP_COOKIE}=`)).map(c => c.slice(APP_COOKIE.length + 1))
/** Issued before its user last signed out of Purgatorium: ended */
/** The role a ticket or cookie carries, as it is now: one taken off OIDC_ADMIN_EMAILS is a user again at once */
const asNow = <T extends { sub: string; role: 'user' | 'admin' }>(v: T, env: NodeJS.ProcessEnv): T => ({ ...v, role: sessionRole(v.sub, v.role, env) })
const signedOutSince = (v: { sub: string; issuedAt: number }) => { const at = signedOutAt(v.sub); return at !== null && v.issuedAt < at }
/** A path on this host only: "/…", not "//…" or "/\…" (another host) */
const localPath = (p: string | null) => p && p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/\\') ? p : '/'

/** The registry speaks its own language (services/consoleTls.ts sends its requests here while the switch is on) */
const registryRefusal = (message: string) => JSON.stringify({ errors: [{ code: 'DENIED', message }] })
const REGISTRY_ASKS = registryRefusal('this server asks for a client certificate: put one into the certs.d folder of your Docker')
const REGISTRY_PROGRAM = registryRefusal('this certificate is for a program in one sandbox: sign in with the registry password of that sandbox, or with an access token limited to it')

/**
 * A program's certificate in the registry: only beside a token that was given for its sandbox (registryToken.ts). Without
 * any the registry itself says 401, and where to get one. The signature is the registry's to check: it reads this same header
 */
function givenFor(authorization: string | null | undefined, sandbox: string): boolean {
  if (!authorization) return true
  const payload = /^Bearer [\w-]+\.([\w-]+)\.[\w-]+$/i.exec(authorization)?.[1]
  if (!payload) return false
  try { return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { p9m_sandbox?: unknown } | null)?.p9m_sandbox === sandbox } catch { return false }
}

/** own: what the request says in OWN_HEADER; ip: where it came from; authorization: its header, for the registry */
export async function decide(r: { host: string; proto: string; uri: string; cookie: string; own?: string | null; ip?: string | null; authorization?: string | null }, deps: Partial<DecideDeps> = {}):
  Promise<{ status: 200 | 302 | 403 | 404; headers: Record<string, string>; body?: string }> {
  const d = { ...defaults, ...deps }
  const host = r.host.replace(/:\d+$/, '').toLowerCase()
  const proto = r.proto === 'http' ? 'http' : 'https'
  // Any valid certificate, or a sandbox's own Docker, which has none; who may do what there is in the registry's token
  if (host === registryHost(d.env)) {
    const { required, owner, sandbox, program } = await d.certificate()
    const programs = !!program && sandbox !== null
    if (!required || owner !== null || (programs && givenFor(r.authorization, sandbox)) || await d.sandbox(r.ip ?? null)) return { status: 200, headers: { Cookie: r.cookie, 'X-P9m-User': '' } }
    return { status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: programs ? REGISTRY_PROGRAM : REGISTRY_ASKS }
  }
  // First: without a certificate nobody learns which addresses there are
  const own = isOwnRequest(host, r.own)
  const certificate = own ? NOT_ASKED : await d.certificate()
  const refused = (body = certificatePage()) => ({ status: 403 as const, headers: { ...CERTIFICATE_HEADERS }, body })
  if (certificate.required && !certificate.owner && !certificate.sandbox) return refused()
  /** Whoever signed in has to be the one the certificate was made for */
  const theirs = (v: { sub: string }) => !certificate.required || certificate.owner === v.sub
  const a = await d.access(host)
  // One for a sandbox: nowhere else, and there not where someone has to sign in (nobody can with it). The same answer for all
  if (certificate.required && !certificate.owner && (a?.sandbox !== certificate.sandbox || (a.access !== 'public' && a.access !== 'certificate'))) return refused()
  if (!a) return { status: 404, headers: {} }
  if (a.access === 'certificate') {
    // Not from an answer to another question: with the switch off nobody looked yet
    const c = own || certificate.required ? certificate : await d.certificate(true)
    const theOwners = !!c.owner && mayOpen('owner', { sub: c.owner, role: isAdminOwner(c.owner, d.env) ? 'admin' : 'user' }, a.owner, d.env)
    if (!own && c.sandbox !== a.sandbox && !theOwners) return refused(certificatePage(APP_ASKS))
    return { status: 200, headers: { Cookie: withoutAppCookie(r.cookie), 'X-P9m-User': '' } }
  }
  if (a.access === 'public') return { status: 200, headers: { Cookie: r.cookie, 'X-P9m-User': '' } }
  // The ticket and the cookie are for the name; the redirects need the port
  const origin = `${proto}://${publicHost(host, proto, d.env)}`
  const url = new URL(r.uri || '/', `${proto}://${host}`)
  if (url.pathname === LANDING) {
    const redeemed = redeemTicket(url.searchParams.get('ticket') ?? '', host)
    const viewer = redeemed && asNow(redeemed, d.env)
    if (viewer && theirs(viewer) && !signedOutSince(viewer) && mayOpen(a.access, viewer, a.owner, d.env, a.allow ?? [])) {
      return { status: 302, headers: { Location: `${origin}${localPath(url.searchParams.get('rd'))}`, 'Set-Cookie': appCookieHeader(appCookieValue(host, { sub: viewer.sub, role: viewer.role }, Date.now(), viewer.cookieS, viewer.issuedAt), proto === 'https', viewer.cookieS), 'Cache-Control': 'no-store' } }
    }
    return { status: 302, headers: { Location: startUrl(`${origin}/`, d.env, a.access), 'Cache-Control': 'no-store' } }
  }
  const viewer = cookieValues(r.cookie).map(v => readAppCookie(v, host)).map(v => v && asNow(v, d.env)).find(v => v && theirs(v) && !signedOutSince(v) && mayOpen(a.access, v, a.owner, d.env, a.allow ?? [])) ?? null
  if (viewer && mayOpen(a.access, viewer, a.owner, d.env, a.allow ?? [])) {
    return { status: 200, headers: { Cookie: withoutAppCookie(r.cookie), 'X-P9m-User': viewer.sub } }
  }
  // No cookie, or one of a user who may not open it: to Purgatorium, which signs in, or shows the refusal page
  // and issues no ticket (so no redirect loop)
  return { status: 302, headers: { Location: startUrl(`${origin}${url.pathname}${url.search}`, d.env, a.access), 'Cache-Control': 'no-store' } }
}
