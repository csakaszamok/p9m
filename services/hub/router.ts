import fs from 'node:fs'
import path from 'node:path'
import { hubEnabled, hubTitle, hubUrl } from './config'
import { errorDetail } from '../outboundNet'
import { hubViewer, hubCookieHeader, HUB_COOKIE, HUB_OIDC_COOKIE } from './session'
import { hubEntries, type HubEntry } from './list'
import { voteCounts, votedBy, addVote, removeVote } from './votes'
import { rssFeed, jsonFeed } from './feed'
import { feedKeyValid } from './feedKey'
import { rememberName } from './names'
import { refreshImages, imageOf } from './images'
import { hubPage, hubLoginPage } from './page'
import { html, redirect } from '../ui/layout'
import { CUSTOM_LOGO, customLogoFile } from '../ui/brand'
import { aboutPage } from '../ui/aboutPage'
import { sameOrigin } from '../principal'
import { CLIENT_IP_HEADER } from '../clientIp'
import { LoginDownError } from '../login/client'
import { login } from '../login/index'
import { hubSignedOut, oidcSignedIn } from '../loginEvents'
import { adminSignIn, oidcFinish } from '../signIn'
import { subAllowed } from '../allowlist'
import { getCookie, SESSION_MAX_AGE } from '../cookies'
import { hubStartResponse, hubNextAfterSignIn, hubRole, HUB_NEXT_COOKIE } from './appStart'
import { allowedBy } from '../appAccess/allow'
import { recordSignOut } from '../appAccess/signouts'
import { visitorsCertificate } from '../appAccess/certificate'
import { CERTIFICATE_HEADERS, certificatePage } from '../ui/certificatePage'

const ASSETS: Record<string, [string, string]> = {
  '/assets/hub.js': ['hub.js', 'text/javascript; charset=utf-8'],
  '/assets/more.js': ['more.js', 'text/javascript; charset=utf-8'],
  '/assets/hub.css': ['hub.css', 'text/css; charset=utf-8'],
  '/assets/logo.svg': ['logo.svg', 'image/svg+xml'],
  // The About page's (license notices)
  '/assets/style.css': ['style.css', 'text/css; charset=utf-8'],
}
const notFound = () => new Response('Not Found', { status: 404 })
const VOTE = /^\/api\/hub\/apps\/([a-z0-9.-]+)\/vote$/
const IMAGE = /^\/api\/hub\/apps\/([a-z0-9.-]+)\/image$/

interface Deps { entries?: () => Promise<HubEntry[]>; refresh?: (list: HubEntry[]) => void }

/** Everything on the Hub host. Purgatorium's own routes never answer here. */
export async function handleHub(req: Request, deps: Deps = {}): Promise<Response> {
  if (!hubEnabled()) return notFound()
  const url = new URL(req.url)
  const p = url.pathname
  const entries = deps.entries ?? (() => hubEntries())

  if (req.method === 'GET' && ASSETS[p]) {
    const [file, type] = ASSETS[p]
    return new Response(fs.readFileSync(path.join(process.cwd(), 'ui', file)), { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' } })
  }
  // The rest, the feeds too, only with a certificate while the server asks for one
  const certificate = await visitorsCertificate()
  if (certificate.required && certificate.owner === null) return new Response(certificatePage(), { status: 403, headers: CERTIFICATE_HEADERS })
  if (req.method === 'GET' && p === '/about') return html(aboutPage())
  if (req.method === 'GET' && p === CUSTOM_LOGO) {
    const logo = customLogoFile()
    return logo ? new Response(logo.body, { headers: { 'Content-Type': logo.type, 'Cache-Control': 'no-cache' } }) : notFound()
  }
  if (req.method === 'GET' && (p === '/feed.xml' || p === '/feed.json')) {
    if (!feedKeyValid(url.searchParams.get('key'))) return notFound()
    const hub = { url: hubUrl(), title: hubTitle() }
    // Invited apps are for the people they list, and a feed is not per viewer
    const list = (await entries()).filter(e => e.access !== 'invited')
    return p === '/feed.xml'
      ? new Response(rssFeed(list, hub), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'max-age=300' } })
      : new Response(jsonFeed(list, hub), { headers: { 'Content-Type': 'application/feed+json; charset=utf-8', 'Cache-Control': 'max-age=300' } })
  }
  if (req.method === 'GET' && p === '/auth/app/start') return hubStartResponse(req)
  if (req.method === 'GET' && p === '/login') {
    const { oidc, provider, adminLogin } = await login().call('info', {})
    return html(hubLoginPage({ title: hubTitle(), error: url.searchParams.get('error'), sso: oidc ? provider : null, admin: adminLogin }))
  }
  if (req.method === 'POST' && p === '/login') {
    if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
    const r = await adminSignIn(req.headers.get(CLIENT_IP_HEADER) ?? 'unknown', new URLSearchParams(await req.text()), 'hub')
    if ('refused' in r) return redirect(`/login?error=${encodeURIComponent(r.refused)}`)
    const headers = new Headers({ location: hubNextAfterSignIn(req) ?? '/', 'set-cookie': hubCookieHeader(HUB_COOKIE, r.cookie, SESSION_MAX_AGE) })
    headers.append('set-cookie', hubCookieHeader(HUB_NEXT_COOKIE, '', 0))
    return new Response(null, { status: 303, headers })
  }
  if (req.method === 'POST' && p === '/logout') {
    if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
    const leaving = await hubViewer(req)
    if (leaving) {
      // Ends this person's app cookies too (invited apps, and their others). First, as in Purgatorium's own sign-out
      recordSignOut(leaving.sub)
      let done = false
      try {
        await login().call('signOut', { hub: getCookie(req, HUB_COOKIE) })
        done = true
      } finally { hubSignedOut(req.headers.get(CLIENT_IP_HEADER) ?? 'unknown', leaving.sub, done) }
    }
    return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': hubCookieHeader(HUB_COOKIE, '', 0) } })
  }
  if (req.method === 'GET' && p === '/auth/oidc') {
    if (!(await login().call('info', {})).oidc) return redirect('/login')
    try {
      const { url: to, flow } = await login().call('oidc.begin', { site: 'hub' })
      return new Response(null, { status: 302, headers: { location: to, 'set-cookie': hubCookieHeader(HUB_OIDC_COOKIE, flow, 600) } })
    } catch (err) {
      if (err instanceof LoginDownError) throw err
      console.error('[hub] oidc discovery failed:', errorDetail(err))
      return redirect(`/login?error=${encodeURIComponent('Sign-in provider unavailable')}`)
    }
  }
  if (req.method === 'GET' && p === '/auth/callback') {
    const headers = new Headers({ 'set-cookie': hubCookieHeader(HUB_OIDC_COOKIE, '', 0) })
    const address = req.headers.get(CLIENT_IP_HEADER) ?? 'unknown'
    const r = await oidcFinish(address, { site: 'hub', query: url.search, flow: getCookie(req, HUB_OIDC_COOKIE) })
    if (!r.ok) {
      headers.set('location', `/login?error=${encodeURIComponent(r.message)}`)
      return new Response(null, { status: 303, headers })
    }
    rememberName(r.email, r.name)
    headers.append('set-cookie', hubCookieHeader(HUB_COOKIE, r.cookie, SESSION_MAX_AGE))
    oidcSignedIn(address, r.email)
    headers.set('location', hubNextAfterSignIn(req) ?? '/')
    headers.append('set-cookie', hubCookieHeader(HUB_NEXT_COOKIE, '', 0))
    return new Response(null, { status: 303, headers })
  }

  const viewer = await hubViewer(req)
  if (req.method === 'GET' && p === '/') return viewer ? html(hubPage({ title: hubTitle(), viewer })) : redirect('/login')
  if (req.method === 'GET' && p === '/api/hub') {
    if (!viewer) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    const counts = voteCounts()
    const mine = votedBy(viewer.sub)
    const list = (await entries()).filter(e => visibleTo(e, viewer.sub))
    // The cards' images: fetched in the background, never in the way of the list
    ;(deps.refresh ?? (l => { refreshImages(l).catch(err => console.error('[hub] images:', err)) }))(list)
    const apps = list.map(({ sandbox: _s, service: _v, port: _p, image: _i, allow: _a, ...e }) => {
      const img = imageOf(e.id)
      return { ...e, image: img ? `/api/hub/apps/${e.id}/image?v=${img.version}` : null, votes: counts[e.id] ?? 0, voted: mine.has(e.id), mine: e.owner === viewer.sub }
    })
    return Response.json({ title: hubTitle(), apps }, { headers: { 'Cache-Control': 'no-store' } })
  }
  const image = req.method === 'GET' ? p.match(IMAGE) : null
  if (image) {
    if (!viewer) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    // An app this viewer does not see on the Hub (an invited one not for them): no image either
    if (!(await entries()).some(e => e.id === image[1] && visibleTo(e, viewer.sub))) return notFound()
    const img = imageOf(image[1])
    if (!img) return notFound()
    // The address carries the version (?v=): a new image gets a new address, so it can be kept long
    return new Response(fs.readFileSync(img.file), { headers: { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } })
  }
  const vote = p.match(VOTE)
  if (vote && (req.method === 'PUT' || req.method === 'DELETE')) {
    if (!viewer) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    if (!sameOrigin(req)) return Response.json({ error: 'Cross-site request rejected' }, { status: 403 })
    const app = (await entries()).find(e => e.id === vote[1] && visibleTo(e, viewer.sub))
    if (!app) return Response.json({ error: 'No such app on the Hub' }, { status: 404 })
    if (req.method === 'PUT') addVote(app.id, viewer.sub); else removeVote(app.id, viewer.sub)
    return Response.json({ votes: voteCounts()[app.id] ?? 0, voted: req.method === 'PUT' })
  }
  return notFound()
}

/** A domain app shows to viewers who can sign in to Purgatorium itself; Hub-only viewers see public apps only. */
export function visibleTo(app: { access?: 'public' | 'domain' | 'invited'; owner?: string; allow?: string[] }, viewerSub: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // Invited: those who may open it (its owner, the admin, the people its p9m.allow lists)
  if (app.access === 'invited') return hubRole(viewerSub, env) === 'admin' || viewerSub.toLowerCase() === (app.owner ?? '').toLowerCase() || allowedBy(viewerSub, app.allow ?? [])
  return app.access !== 'domain' || subAllowed(viewerSub, viewerSub === 'admin' ? 'admin' : 'user', env)
}
