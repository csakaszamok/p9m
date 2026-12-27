import { pageSession } from '../ui/layout'
import { titleSuffix } from '../ui/brand'
import { getCookie, cookieHeader } from '../cookies'
import { publicUrl } from '../publicUrl'
import type { Session } from '../session'
import { accessOfHost, type HostAccess } from './hosts'
import { mayOpen } from './level'
import { issueTicket, signNext, readNext, appCookieSeconds } from './sign'
import { LANDING, appAddress, startUrl } from './decide'
import { visitorsCertificate, type VisitorsCertificate } from './certificate'
import { CERTIFICATE_HEADERS, certificatePage } from '../ui/certificatePage'
import { hubEnabled } from '../hub/config'
import { publicHost } from '../publicPorts'

/**
 * /auth/app/start, on Purgatorium's own host (its session cookie is here): sign the visitor in, then hand the app's
 * host a one-time ticket, or say that this app is not open to them. Only for addresses of this Purgatorium's sandbox apps.
 */
export const NEXT_COOKIE = 'p9m_next'
const START = '/auth/app/start?'
export interface StartDeps { session: (req: Request) => (Session & { at: number }) | null; access: (host: string) => Promise<HostAccess | null>; certificate: () => Promise<VisitorsCertificate>; env: NodeJS.ProcessEnv }
const defaults: StartDeps = { session: req => pageSession(req), access: h => accessOfHost(h), certificate: visitorsCertificate, env: process.env }

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const page = (status: number, title: string, body: string) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}${titleSuffix()}</title><link rel="stylesheet" href="/assets/style.css"></head><body class="login"><main class="card"><h1>${esc(title)}</h1>${body}</main></body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
const notAnApp = () => page(400, 'Not an app address', '<p>This link does not lead to an app here.</p>')

export async function startResponse(req: Request, deps: Partial<StartDeps> = {}): Promise<Response> {
  const d = { ...defaults, ...deps }
  // Which addresses there are is not said without one
  const certificate = await d.certificate()
  if (certificate.required && certificate.owner === null) return new Response(certificatePage(), { status: 403, headers: CERTIFICATE_HEADERS })
  const self = new URL(req.url)
  let target: URL
  try { target = new URL(self.searchParams.get('rd') ?? '') } catch { return notAnApp() }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return notAnApp()
  const a = await d.access(target.host)
  if (!a) return notAnApp()
  // Public, or for a certificate: nothing to hand over (the app itself would receive a ticket)
  if (a.access === 'public' || a.access === 'certificate') return new Response(null, { status: 302, headers: { location: appAddress(target, d.env), 'cache-control': 'no-store' } })
  // Invited: its people sign in on the Hub, which hands out the ticket
  if (a.access === 'invited' && hubEnabled(d.env)) return new Response(null, { status: 302, headers: { location: startUrl(appAddress(target, d.env), d.env, 'invited'), 'cache-control': 'no-store' } })
  const viewer = d.session(req)
  if (!viewer) {
    const back = `${START}${self.searchParams.toString()}`
    // Like the session cookie (Secure when PUBLIC_URL is https), and signed
    return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookieHeader(NEXT_COOKIE, signNext(back), 600), 'cache-control': 'no-store' } })
  }
  if (!mayOpen(a.access, viewer, a.owner, d.env, a.allow ?? [])) {
    const who = a.access === 'owner' || a.access === 'invited' ? 'only to its owner' : 'only to people who can sign in to this Purgatorium'
    return page(403, 'Not open to you', `<p>This app is open ${who}. You are signed in as <b>${esc(viewer.sub)}</b>.</p><form method="post" action="/logout"><button class="link">Sign out</button> to use another account.</form>`)
  }
  // Over Purgatorium's own scheme, never the one in rd (http would show the ticket on the way), and on its port; the
  // ticket is for the host without a port, as /auth/app reads it
  const scheme = publicUrl().startsWith('https://') || target.protocol === 'https:' ? 'https' : 'http'
  const landing = new URL(`${scheme}://${publicHost(target.hostname, scheme, d.env)}${LANDING}`)
  // The cookie lasts APP_COOKIE_HOURS, never past this session's end. From when the login service was asked, not now:
  // signed out while this request waited, its ticket is refused
  landing.searchParams.set('ticket', issueTicket(target.hostname, { sub: viewer.sub, role: viewer.role }, viewer.at, appCookieSeconds(viewer.exp)))
  landing.searchParams.set('rd', `${target.pathname}${target.search}`)
  return new Response(null, { status: 302, headers: { location: landing.toString(), 'cache-control': 'no-store' } })
}

// The /p9m:init approval page sends the visitor through sign-in too, the Claude desktop session chooser, the Backups
// page, and a sandbox's pages: its terminal (/p9m:teleport's link), its lock, its outgoing traffic, the permission to copy it
const ACTIVATE = '/activate?'
const CHOOSE = '/desktop/choose?'
const BACKUPS = '/backups'
const SANDBOX_PAGE = /^\/sandboxes\/[A-Za-z0-9_.-]+\/(terminal|lock-page|egress-page|copy-consent)(\?|$)/

/** Where to go after signing in: only back to /auth/app/start, /activate, /desktop/choose, the Backups page or one of those pages of a sandbox, from the signed cookie they set, nowhere else. */
export function nextAfterSignIn(req: Request): string | null {
  const v = readNext(getCookie(req, NEXT_COOKIE))
  // No control characters: the value becomes a Location header
  return v && (v.startsWith(START) || v.startsWith(ACTIVATE) || v.startsWith(CHOOSE) || v === BACKUPS || SANDBOX_PAGE.test(v)) && !/[\u0000-\u001f\u007f]/.test(v) ? v : null
}
