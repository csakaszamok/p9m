import { titleOf } from '../../services/title'
import { escapeHtml, pageSession } from '../../services/ui/layout'
import { activatePage, displayCode, expiredPage, fullSandboxName, messagePage, newSandboxTemplate, statusPage } from '../../services/ui/activatePage'
import { cookieHeader } from '../../services/cookies'
import { NEXT_COOKIE } from '../../services/appAccess/start'
import { signNext } from '../../services/appAccess/sign'
import { deviceByUserCode } from '../../services/deviceAuth'
import { getOwnedSandbox } from '../../services/access'
import { throwSignIn } from '../../services/login/asCaller'
import { dockerAccessState } from '../../services/dockerAccess'
import { rawNameOf } from '../../services/naming'
import { clientIp } from '../../services/clientIp'
import { onAdminHost, userUrl } from '../../services/userHost'
import { audited } from '../../services/audit/audited'

const ENABLE = 'Enable Docker access and approve'

// Only what /p9m:init asked for: one of the user's sandboxes by its name, or a new one. Nothing to pick here.
export default audited('GET activate', async (req: Request): Promise<Response> => {
  const code = new URL(req.url).searchParams.get('code') ?? ''
  // USER_HOST on: approved on the users' address (a code from a client that still has UI_HOST)
  if (onAdminHost(req)) return new Response(null, { status: 303, headers: { location: `${userUrl()}/activate?code=${encodeURIComponent(code)}`, 'cache-control': 'no-store' } })
  const session = pageSession(req)
  if (!session) {
    // Back here after sign-in, signed like /auth/app/start's
    const next = cookieHeader(NEXT_COOKIE, signNext('/activate?code=' + encodeURIComponent(code)), 600)
    return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': next, 'cache-control': 'no-store' } })
  }
  const device = code ? deviceByUserCode(code) : null
  if (!device) return expiredPage()
  if (device.status !== 'pending') return statusPage(device.status)

  let what: string
  let approve = 'Approve'
  let busy = 'Approving…'
  let note = ''
  const who = device.desktop ? 'the Claude desktop setup' : '/p9m:init'
  if (device.desktop && device.sandbox) {
    let fixed: { name: string }
    try { fixed = await getOwnedSandbox({ sub: session.sub, role: session.role, via: 'session' }, fullSandboxName(device.sandbox)) } catch (err) {
      throwSignIn(err)
      return messagePage(`You have no sandbox named ${rawNameOf(fullSandboxName(device.sandbox)) ?? device.sandbox}.`, 403, 'error')
    }
    what = `The Claude desktop app on your computer asks to open <b>${escapeHtml(rawNameOf(fixed.name) ?? fixed.name)}</b>: its token will reach this sandbox too, and its SSH key gets into it.`
  } else if (device.desktop) {
    what = 'The Claude desktop app on your computer asks to create sandboxes for you. It gets a token that reaches only the sandboxes it creates (90 days).'
  } else if (device.sandbox) {
    // The admin may tie a user's sandbox; never saying whether someone else's exists
    let fixed: { name: string; status: string }
    try { fixed = await getOwnedSandbox({ sub: session.sub, role: session.role, via: 'session' }, fullSandboxName(device.sandbox)) } catch (err) {
      throwSignIn(err)
      return messagePage(`You have no sandbox named ${rawNameOf(fullSandboxName(device.sandbox)) ?? device.sandbox}: run /p9m:init without a name for a new one.`, 403, 'error')
    }
    const has = titleOf(fixed.name)
    if (!has && device.title) note = `<p class="muted">It gets the title <bdi>${escapeHtml(device.title)}</bdi>: change it on its page any time.</p>`
    what = `Claude Code asks for access to <b>${escapeHtml(rawNameOf(fixed.name) ?? fixed.name)}</b>${has ? ` (<bdi>${escapeHtml(has)}</bdi>)` : ''}: a token for this sandbox only and its Docker keys, written into the project's <code>.p9m</code> folder.`
    if (dockerAccessState(fixed.name) !== 'ready') {
      approve = ENABLE
      busy = 'Turning on Docker access…'
      if (fixed.status !== 'deep_sleep') note += '<p class="muted">The sandbox restarts to turn on Docker access (~30 s).</p>'
    }
  } else {
    what = `Claude Code asks for a new sandbox from the <b>${escapeHtml(newSandboxTemplate(device.template))}</b> template: a token for it only and its Docker keys, written into the project's <code>.p9m</code> folder.`
    approve = 'Create and approve'
    busy = 'Creating the sandbox…'
    if (device.title) note = `<p class="muted">Its title will be <bdi>${escapeHtml(device.title)}</bdi>: change it on its page any time.</p>`
    note += '<p class="muted">Creating it takes up to a minute: keep this page open.</p>'
  }
  // Asked for from another network than this browser's: most likely someone else's code
  const here = clientIp(req)
  const elsewhere = device.ip && here && device.ip !== here
    ? `<p class="approve-warn">This code was asked for from another address (${escapeHtml(device.ip)}) than this browser's (${escapeHtml(here)}). Deny it unless you ran ${who} on another machine yourself.</p>`
    : ''
  const pretty = displayCode(code)
  return activatePage(`<p class="user-code">${escapeHtml(pretty)}</p>
  <form method="post" action="/activate" data-activate>
    <input type="hidden" name="code" value="${escapeHtml(pretty)}">
    <p>${what}</p>
    ${note}
    ${elsewhere}
    <p class="approve-warn">Approve only if you just ran ${who} yourself and ${device.desktop ? 'it' : 'Claude Code'} shows this same code. Never approve a code someone sent you.</p>
    <div class="actions"><button class="primary" name="decision" value="approve" data-busy="${busy}">${approve}</button><button name="decision" value="deny" data-busy="Denying…" formnovalidate>Deny</button></div>
  </form>`)
})
