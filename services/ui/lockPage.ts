// The page where a sandbox's owner, who has no panel, locks and unlocks it (GET and POST /sandboxes/:name/lock-page,
// POST /sandboxes/:name/unlock-page)
import { escapeHtml, pageSession } from './layout'
import { activatePage } from './activatePage'
import { crossSite, ownedBy } from './copyConsentPage'
import { LockedError, lockOf } from '../lock'
import { rawNameOf } from '../naming'
import { sameOrigin, type Principal } from '../principal'
import { setAuditActor } from '../audit/context'

const HEADING = 'Lock this sandbox'

// Not 404: Traefik puts its own not-found page in place of every 404
export const notOwner = () => activatePage('<p class="error">Only the owner of this sandbox can lock and unlock it here.</p>', 403, HEADING)

export function lockPage(name: string, note = '', status = 200): Response {
  const short = `<code>${escapeHtml(rawNameOf(name) ?? name)}</code>`
  const lock = lockOf(name)
  const form = (action: string, label: string) => `<form method="post" action="/sandboxes/${encodeURIComponent(name)}/${action}"><button>${label}</button></form>`
  const since = lock?.at ? ` since ${escapeHtml(lock.at.slice(0, 16).replace('T', ' '))} UTC` : ''
  const body = !lock
    ? `<p>${short} is not locked.</p>
  <p class="muted">Locked, it stays asleep once it sleeps: no visit, connection, tool or agent wakes it, and visitors read that it is locked. While it still runs, all works as before. Locking does not put it to sleep.</p>
  ${form('lock-page', 'Lock')}`
    : lock.role === 'admin'
      ? `<p>${short}: Locked by an admin${since}. Only an admin can unlock it.</p>`
      : `<p>${short} is locked${since}.</p><p class="muted">Unlocking does not start it: the next visit does.</p>${form('unlock-page', 'Unlock')}`
  return activatePage(`${note ? `<p>${escapeHtml(note)}</p>` : ''}${body}`, status, HEADING)
}

/** The page's two buttons: only the owner's browser session; a token (a coding agent) cannot. */
export async function lockPageChange(req: Request, change: (name: string, p: Principal) => Promise<void>, done: string): Promise<Response> {
  const session = pageSession(req)
  if (!session) return new Response(null, { status: 303, headers: { location: '/login' } })
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  if (!sameOrigin(req)) return crossSite()
  let name: string
  try { name = decodeURIComponent(new URL(req.url).pathname.split('/')[2]) } catch { return notOwner() }
  if (!await ownedBy(name, session.sub)) return notOwner()
  try { await change(name, { sub: session.sub, role: session.role, via: 'session' }) } catch (err) {
    if (err instanceof LockedError) return lockPage(name, '', req.url.endsWith('/unlock-page') ? 403 : 423)
    throw err
  }
  return lockPage(name, done)
}
