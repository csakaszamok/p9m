import { titleSuffix } from '../ui/brand'
import { getCookie } from '../cookies'
import { oidcAdmin } from '../allowlist'
import { accessOfHost, type HostAccess } from '../appAccess/hosts'
import { mayOpen } from '../appAccess/level'
import { issueTicket, signNext, readNext, appCookieSeconds } from '../appAccess/sign'
import { LANDING, appAddress, startUrl } from '../appAccess/decide'
import { publicHost } from '../publicPorts'
import { hubEnabled, hubUrl } from './config'
import { hubViewer, hubCookieHeader } from './session'

/**
 * /auth/app/start on the Hub's host: the people an invited app lists (p9m.allow) sign in here, never in Purgatorium
 * itself. With the Hub session, it hands the app's host the same one-time ticket as Purgatorium's /auth/app/start.
 * Only for invited apps: any other level goes on to Purgatorium (or straight through when public), so the Hub never
 * becomes a ticket issuer for domain or owner apps.
 */
export const HUB_NEXT_COOKIE = 'p9m_hub_next'
const START = '/auth/app/start?'
type HubStartViewer = { sub: string; exp: number; at: number }
export interface HubStartDeps { session: (req: Request) => HubStartViewer | null | Promise<HubStartViewer | null>; access: (host: string) => Promise<HostAccess | null>; env: NodeJS.ProcessEnv }
const defaults: HubStartDeps = { session: req => hubViewer(req), access: h => accessOfHost(h), env: process.env }

/** Hub sessions carry no role: the password admin and the OIDC_ADMIN_EMAILS addresses are the admin. */
export function hubRole(sub: string, env: NodeJS.ProcessEnv = process.env): 'user' | 'admin' {
  return sub === 'admin' || oidcAdmin(sub, env) ? 'admin' : 'user'
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const page = (status: number, title: string, body: string) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}${titleSuffix()}</title><link rel="stylesheet" href="/assets/style.css"></head><body class="login"><main class="card"><h1>${esc(title)}</h1>${body}</main></body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
const notAnApp = () => page(400, 'Not an app address', '<p>This link does not lead to an app here.</p>')
const go = (location: string) => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } })

export async function hubStartResponse(req: Request, deps: Partial<HubStartDeps> = {}): Promise<Response> {
  const d = { ...defaults, ...deps }
  const self = new URL(req.url)
  let target: URL
  try { target = new URL(self.searchParams.get('rd') ?? '') } catch { return notAnApp() }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return notAnApp()
  const a = await d.access(target.host)
  if (!a) return notAnApp()
  if (a.access === 'public' || a.access === 'certificate') return go(appAddress(target, d.env))
  if (a.access !== 'invited' || !hubEnabled(d.env)) return go(startUrl(appAddress(target, d.env), d.env))
  const viewer = await d.session(req)
  if (!viewer) {
    return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': hubCookieHeader(HUB_NEXT_COOKIE, signNext(`${START}${self.searchParams.toString()}`), 600), 'cache-control': 'no-store' } })
  }
  const who = { sub: viewer.sub, role: hubRole(viewer.sub, d.env) }
  if (!mayOpen('invited', who, a.owner, d.env, a.allow ?? [])) {
    return page(403, 'Not open to you', `<p>This app is open only to the people its owner invited. You are signed in as <b>${esc(viewer.sub)}</b>.</p><form method="post" action="/logout"><button class="link">Sign out</button> to use another account.</form>`)
  }
  // Over the Hub's own scheme, never the one in rd, and on its port; the ticket is for the host without a port, as
  // /auth/app reads it
  const scheme = hubUrl(d.env).startsWith('https://') || target.protocol === 'https:' ? 'https' : 'http'
  const landing = new URL(`${scheme}://${publicHost(target.hostname, scheme, d.env)}${LANDING}`)
  // The cookie lasts APP_COOKIE_HOURS, never past this Hub session's end; from when it was asked, as Purgatorium's
  landing.searchParams.set('ticket', issueTicket(target.hostname, who, viewer.at, appCookieSeconds(viewer.exp)))
  landing.searchParams.set('rd', `${target.pathname}${target.search}`)
  return go(landing.toString())
}

/** Where to go after signing in to the Hub: only back to its own /auth/app/start, from the signed cookie it set. */
export function hubNextAfterSignIn(req: Request): string | null {
  const v = readNext(getCookie(req, HUB_NEXT_COOKIE))
  return v && v.startsWith(START) && !/[\u0000-\u001f\u007f]/.test(v) ? v : null
}
