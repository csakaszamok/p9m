import { escapeHtml, pageSession } from '../../../services/ui/layout'
import { chooseDone, chooseExpired, chooseNotYours, choosePage } from '../../../services/ui/desktopChoosePage'
import { cookieHeader } from '../../../services/session'
import { NEXT_COOKIE } from '../../../services/appAccess/start'
import { signNext } from '../../../services/appAccess/sign'
import { sessionById } from '../../../services/desktopSessions'
import { visibleSandboxStates } from '../../../services/access'
import { rawNameOf } from '../../../services/naming'
import { hasDocker } from '../../../services/capabilities'
import { onAdminHost, userUrl } from '../../../services/userHost'
import { audited } from '../../../services/audit/audited'

const label = (status: string) => status === 'running' ? 'running' : status === 'deep_sleep' ? 'deep sleep' : 'asleep'

// The Claude desktop app's session request: New sandbox, or one of the signed-in owner's own. Only the owner of the
// token that asked sees anything here.
export default audited('GET desktop/choose', async (req: Request): Promise<Response> => {
  const id = new URL(req.url).searchParams.get('id') ?? ''
  const here = `/desktop/choose?id=${encodeURIComponent(id)}`
  // USER_HOST on: picked on the users' address, where they sign in
  if (onAdminHost(req)) return new Response(null, { status: 303, headers: { location: `${userUrl()}${here}`, 'cache-control': 'no-store' } })
  const session = pageSession(req)
  if (!session) {
    // Back here after sign-in, signed like /auth/app/start's
    const next = cookieHeader(NEXT_COOKIE, signNext(here), 600)
    return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': next, 'cache-control': 'no-store' } })
  }
  const s = id ? sessionById(id) : null
  if (!s || s.status === 'expired') return chooseExpired()
  // The admin too: a request is only ever its owner's to pick for
  if (s.owner !== session.sub) return chooseNotYours(session.sub, id)
  if (s.status !== 'pending') return chooseDone(s.status, s.error)

  // Their own sandboxes only (as a user, also for the admin): the owner check the approve step makes again
  // Only those with a Docker: the session runs in their claude-code container
  const mine = (await visibleSandboxStates({ sub: session.sub, role: 'user', via: 'session' }))
    .filter(sb => hasDocker(sb.name)).sort((a, b) => a.name.localeCompare(b.name))
  // A dropdown, however many there are (a button each ran off the page); none picked at first, so Open picks nothing by
  // mistake (the browser holds it back until one is chosen)
  const options = mine.map(sb => {
    const raw = rawNameOf(sb.name) ?? sb.name
    return `<option value="${escapeHtml(sb.name)}" data-busy="${escapeHtml(sb.status === 'running' ? `Opening ${raw}…` : `Waking ${raw}…`)}">${escapeHtml(raw)} — ${label(sb.status)}</option>`
  }).join('\n          ')
  const pick = mine.length ? `<div class="pick">
        <select name="sandbox" required aria-label="One of your sandboxes">
          <option value="" selected disabled>One of your sandboxes…</option>
          ${options}
        </select>
        <button name="open" value="1" data-busy="Opening…" data-busy-pick>Open</button>
      </div>` : ''
  return choosePage(`<form method="post" action="/desktop/choose" data-activate>
    <input type="hidden" name="id" value="${escapeHtml(id)}">
    <p>The Claude desktop app on your computer asks to open a session. Pick the sandbox it runs in: the app's SSH key gets into that sandbox's claude-code container, and its token reaches the sandbox.</p>
    <p class="approve-warn">Pick only if you just chose the p9m session item in the Claude desktop app yourself. Never pick for a link someone sent you.</p>
    <div class="actions choose">
      <button class="primary" name="new" value="1" formnovalidate data-busy="Creating the sandbox…">New sandbox</button>
      ${pick}
    </div>
  </form>`)
})
