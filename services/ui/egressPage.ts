// The page where a sandbox's owner, who has no panel, sees and changes its outgoing traffic (GET
// /sandboxes/:name/egress-page, and its five forms: POST …/egress-page/allow, remove, refuse, unrefuse, mode). As lock-page: the
// owner's browser session only, from this site. Every host and reason on it comes from the sandbox: escaped.
import path from 'node:path'
import { createRequire } from 'node:module'
import { escapeHtml, pageSession } from './layout'
import { activatePage } from './activatePage'
import { moreDetails } from './more'
import { crossSite, ownedBy } from './copyConsentPage'
import { rawNameOf } from '../naming'
import { sameOrigin, type Principal } from '../principal'
import { setAuditActor } from '../audit/context'
import { egressView, type EgressView } from '../egress/view'
import { allow, EgressError, refuse, remove, setMode, unrefuse } from '../egress/actions'
import type { Refused, Waiting } from '../egress/seen'

const HEADING = 'Outgoing traffic'
const REASON = 200
const BODY_MAX = 16 * 1024

/** The tab's words (ui/egress.js), one source for both: why it is not filtered, and what to do about a needs-an-admin line */
interface TabWords { FILTERED: Record<Exclude<EgressView['filtered'], 'yes'>, string>; ASK_TEXT: string; REFUSED_TEXT: Record<EgressView['mode'], string>; WAS: Record<NonNullable<Waiting['was']>, string> }
const words = createRequire(path.join(process.cwd(), 'ui', 'egress.js'))('./egress.js') as TabWords
export const { FILTERED, ASK_TEXT, REFUSED_TEXT, WAS } = words

// Not 404: Traefik puts its own not-found page in place of every 404
export const notOwner = () => activatePage('<p class="error">Only the owner of this sandbox can see and change its outgoing traffic here.</p>', 403, HEADING)

type Target = { host: string; port?: number; ping?: true }
const text = (t: Target) => t.ping ? `ping ${t.host}` : t.port === undefined ? t.host : `${t.host}:${t.port}`
const cut = (s: string) => s.length > REASON ? `${s.slice(0, REASON)}…` : s
function ago(iso: string): string {
  const min = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000))
  if (!Number.isFinite(min) || min < 1) return 'just now'
  return min < 60 ? `${min} min ago` : min < 1440 ? `${Math.floor(min / 60)} h ago` : `${Math.floor(min / 1440)} d ago`
}

/** The page's forms post to the sandbox's own address: its name as the router gave it, encoded */
function forms(name: string) {
  const to = (act: string) => `/sandboxes/${encodeURIComponent(name)}/egress-page/${act}`
  const hidden = (t: Target) => `<input type="hidden" name="host" value="${escapeHtml(t.host)}">${t.port === undefined ? '' : `<input type="hidden" name="port" value="${escapeHtml(String(Number(t.port)))}">`}${t.ping ? '<input type="hidden" name="ping" value="true">' : ''}`
  const port = '<input name="port" type="number" min="1" max="65535" value="443" placeholder="80 and 443" aria-label="Port (empty: 80 and 443)">'
  return {
    allow: (t: Target) => `<form method="post" action="${to('allow')}">${hidden(t)}${t.port === undefined ? port : ''}<button>Allow</button> <button name="for" value="1h">1 hour</button></form>`,
    add: () => `<form method="post" action="${to('allow')}"><input name="host" required maxlength="300" placeholder="api.example.com" aria-label="Name, address or range">${port}<button>Allow</button> <button name="for" value="1h">1 hour</button></form>`,
    refuse: (t: Target) => `<form method="post" action="${to('refuse')}">${hidden(t)}<button>Refuse</button></form>`,
    unrefuse: (t: Target) => `<form method="post" action="${to('unrefuse')}">${hidden(t)}<button aria-label="${escapeHtml(`Forget the refusal of ${text(t)}`)}">Remove</button></form>`,
    remove: (t: Target) => `<form method="post" action="${to('remove')}">${hidden(t)}<button aria-label="${escapeHtml(`Remove ${text(t)} from allowed`)}">Remove</button></form>`,
    mode: (field: string, value: string, label: string) => `<form method="post" action="${to('mode')}"><button name="${field}" value="${value}">${label}</button></form>`,
  }
}

function waitingLine(w: Waiting, v: EgressView, f: ReturnType<typeof forms>): string {
  const asked = w.asked ? `<br><span class="muted">${w.asked.by === 'api' ? 'asked over the API' : 'asked from inside the sandbox'}: “${escapeHtml(cut(w.asked.reason))}”</span>` : ''
  const folded = w.folded !== undefined ? ` <span class="muted">${escapeHtml(String(Number(w.folded)))} names under it</span>` : ''
  const open = w.needs === 'admin' && !v.may.admin
    ? `<p><span class="egress-needs">needs an admin</span> <span class="muted">${escapeHtml(ASK_TEXT)}</span></p>`
    : w.folded === undefined ? f.allow(w) : ''
  return `<li><code>${escapeHtml(text(w))}</code> ${escapeHtml(String(Number(w.count)))}× · ${ago(w.last)}${folded}${w.was ? `<br><span class="muted">${escapeHtml(WAS[w.was])}</span>` : ''}${asked}${open}${f.refuse(w)}</li>`
}

function refusedLine(x: Refused, v: EgressView, f: ReturnType<typeof forms>): string {
  const count = Number(x.count)
  const tried = count === 0 ? 'not tried since' : `tried ${escapeHtml(String(count))}× since${x.last === undefined ? '' : `, ${ago(x.last)}`}`
  const open = x.needs === 'admin' && !v.may.admin ? '<p><span class="egress-needs">needs an admin</span></p>' : x.folded === undefined ? f.allow(x) : ''
  return `<li><code>${escapeHtml(text(x))}</code> refused ${ago(x.at)} · ${tried}${open}${f.unrefuse(x)}</li>`
}

/** A list of the page: a long one's rest behind More */
const listOf = (items: string[], what: string, keep?: (item: string, i: number) => boolean) => moreDetails(items, what, rows => `<ul class="egress-list">${rows}</ul>`, keep)

/** The page: the rules of a sandbox its owner (the session) sees; a note (what was done) or an error above them. */
export function egressPage(name: string, runtime: string, who: Principal, said: { note?: string; error?: string } = {}, status = 200): Response {
  return activatePage(egressPageBody(name, egressView(name, runtime, who), said), status, HEADING)
}

/** The page's card, from the view: HTML, every value from the sandbox escaped. */
export function egressPageBody(name: string, v: EgressView, said: { note?: string; error?: string } = {}): string {
  const short = `<code>${escapeHtml(rawNameOf(name) ?? name)}</code>`
  const top = (said.error ? `<p class="error">⚠ ${escapeHtml(said.error)}</p>` : '') + (said.note ? `<p>${escapeHtml(said.note)}</p>` : '')
  if (v.filtered !== 'yes') return `${top}<p>${short}: ${escapeHtml(FILTERED[v.filtered])}</p>`
  const f = forms(name)
  const mode = v.mode === 'block'
    ? `<p>${short} is in <strong>block</strong> mode: only what is allowed gets out (the list below and the base list); the rest is refused and waits here.</p>${v.may.monitor ? f.mode('mode', 'monitor', 'Switch to monitor mode') : '<p class="muted">Only an admin can switch it to monitor mode.</p>'}`
    : `<p>${short} is in <strong>monitor</strong> mode: everything gets out but private addresses, and is listed here.${v.private_open ? ' Private addresses are open too (set by an admin).' : ''}</p>${f.mode('mode', 'block', 'Switch to block mode')}`
  const waiting = v.waiting.length ? listOf(v.waiting.map(w => waitingLine(w, v, f)), 'waiting addresses') : '<p class="muted">Nothing waits: nothing was refused lately.</p>'
  const refused = v.refused.length ? `
  <h2>Refused (${v.refused.length})</h2><p class="muted">${escapeHtml(REFUSED_TEXT[v.mode])}</p>${listOf(v.refused.map(x => refusedLine(x, v, f)), 'refused addresses')}` : ''
  const left = (until: string) => `${Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 60000))} minutes left`
  const entries = v.entries.map(e => `<li><code>${escapeHtml(text(e))}</code> <span class="muted">${e.until ? left(e.until) : 'until removed'}${e.by_admin ? ' · by an admin' : ''}</span>${!e.by_admin || v.may.admin ? f.remove(e) : ''}</li>`)
  const base = `<p>Base list (${v.base_list.entries.length}): ${v.base_list.on ? 'on' : 'off'} <span class="muted">(allowed for every sandbox in block mode, set by the admin)</span></p>${f.mode('base_list', v.base_list.on ? 'off' : 'on', v.base_list.on ? 'Turn the base list off' : 'Turn the base list on')}`
  /** The one the note above says was just allowed: not behind More */
  const added = (e: Target) => [`allowed: ${text(e)}.`, `allowed: ${text(e)},`].some(s => !!said.note?.toLowerCase().startsWith(s.toLowerCase()))
  const where = v.destinations.length ? listOf(v.destinations.map(d => `<li><code>${escapeHtml(text(d))}</code> <span class="muted">${escapeHtml(String(Number(d.connections)))} connections</span></li>`), 'destinations') : '<p class="muted">Nothing yet.</p>'
  return `${top}${mode}
  <h2>Waiting (${v.waiting.length})</h2>${waiting}${refused}
  <h2>Allowed here</h2>${entries.length ? listOf(entries, 'allowed addresses', (_, i) => added(v.entries[i])) : '<p class="muted">Nothing allowed here yet.</p>'}${base}
  <h2>Allow an address</h2><p class="muted">A name, *.name, an address or range; the port is 443 unless you change it; empty: 80 and 443.</p>${f.add()}
  <h2>Where it talked to, 30 days</h2>${where}`
}

/** The form's fields; a port typed is a number when it is one (targetOf names it otherwise). */
async function fieldsOf(req: Request): Promise<URLSearchParams> {
  const raw = await req.text()
  if (Buffer.byteLength(raw) > BODY_MAX) throw new EgressError(413, `The form is over ${BODY_MAX} bytes`)
  return new URLSearchParams(raw)
}
function targetIn(q: URLSearchParams): Record<string, unknown> {
  const port = (q.get('port') ?? '').trim()
  // A ping entry's Remove (an admin's own sandbox): wantOf reads it
  const ping = q.get('ping')
  return { host: (q.get('host') ?? '').trim(), ...(port ? { port: /^\d+$/.test(port) ? Number(port) : port } : {}), ...(ping !== null ? { ping: ping === 'true' ? true : ping } : {}) }
}
const said = (t: Record<string, unknown>) => t.ping === true ? `ping ${t.host}` : t.port === undefined ? String(t.host) : `${t.host}:${t.port}`

/** What each form does, and what the page says after it */
const PAGE_ACTIONS: Record<'allow' | 'remove' | 'refuse' | 'unrefuse' | 'mode', (name: string, who: Principal, q: URLSearchParams) => Promise<string>> = {
  async allow(name, who, q) {
    const t = targetIn(q), hour = q.get('for') === '1h'
    await allow(name, who, { entries: [t], ...(hour ? { for: '1h' } : {}) })
    return `Allowed: ${said(t)}${hour ? ', for 1 hour' : ''}.`
  },
  async remove(name, who, q) {
    const t = targetIn(q)
    if (!await remove(name, who, t)) return `Not in the allowed list any more: ${said(t)}.`
    return `Removed: ${said(t)}. Connections open stay open.${t.ping === true ? '' : ' It waits again, unless something else allows it.'}`
  },
  async refuse(name, who, q) {
    const t = targetIn(q)
    await refuse(name, t, who)
    return `Refused: ${said(t)}. It waits no more, until it is asked for again with a reason or taken off the refused list.`
  },
  async unrefuse(name, who, q) {
    const t = targetIn(q)
    await unrefuse(name, t, who)
    return `No longer refused by hand: ${said(t)}. Nothing is opened: the next time it is tried, it waits again.`
  },
  async mode(name, who, q) {
    const keys = [...q.keys()]
    const m = q.get('mode'), b = q.get('base_list')
    if (keys.length !== 1 || (m === null && b === null) || (m !== null && m !== 'block' && m !== 'monitor') || (b !== null && b !== 'on' && b !== 'off')) throw new EgressError(400, 'Send the mode (block or monitor), or the base list on or off')
    const warning = await setMode(name, who, m !== null ? { mode: m } : { base_list: b === 'on' })
    const done = m !== null ? `Switched to ${m} mode.` : `The base list is ${b}.`
    return warning ? `${done} ${warning}` : done
  },
}

/** A form: only the owner's browser session, from this site; a token (a coding agent) cannot. */
export async function egressPageChange(req: Request, act: keyof typeof PAGE_ACTIONS): Promise<Response> {
  const session = pageSession(req)
  if (!session) return new Response(null, { status: 303, headers: { location: '/login' } })
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  if (!sameOrigin(req)) return crossSite()
  let name: string
  try { name = decodeURIComponent(new URL(req.url).pathname.split('/')[2]) } catch { return notOwner() }
  const sandbox = await ownedBy(name, session.sub)
  if (!sandbox) return notOwner()
  const who: Principal = { sub: session.sub, role: session.role, via: 'session' }
  const runtime = sandbox.runtime ?? ''
  try {
    return egressPage(name, runtime, who, { note: await PAGE_ACTIONS[act](name, who, await fieldsOf(req)) })
  } catch (err) {
    if (!(err instanceof EgressError)) throw err
    const where = typeof err.extra.host === 'string' ? ` (${said(err.extra)})` : ''
    // Not 404: Traefik would put its own page in place of this one
    return egressPage(name, runtime, who, { error: `${err.message}${where}` }, err.status === 404 ? 409 : err.status)
  }
}
