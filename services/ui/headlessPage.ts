// Users get and use their sandboxes from their coding agent (/p9m:init, approved in /activate), and with
// USER_CONSOLE=true also in the web UI on UI_HOST: the sandbox list and their certificates, in the Simple view (advanced: the Advanced one
// too). The admin keeps every page.
import type { Session } from '../session'
import { publicUrl } from '../publicUrl'
import { isUserHost, onAdminHost, onAdvancedConsole, onUserConsole, userConsole, userUrl } from '../userHost'
import { escapeHtml, html, pageSession, redirect } from './layout'
import { brandTitle, faviconTag, logoImg } from './brand'
import { aboutFoot } from './aboutFoot'
import { executor, systemCaller } from '../executor'

// A user's pages in the console in either mode
const USER_PAGES = new Set(['/', '/archived', '/settings/keys', '/settings/certificates'])
// With USER_CONSOLE=advanced also those whose API their token reaches (the
// logs page checks the sandbox is theirs). All sandboxes, the Audit log and Outgoing traffic stay the admin's.
const ADVANCED_PAGES = /^\/(overview|settings\/(tokens|ssh-keys)|sandboxes\/[^/]+\/logs)$/

/**
 * The session of a web UI page (the admin's); a user's sign-in gets the page that points to Claude Code, or, in the
 * console (USER_CONSOLE), the sandbox list, their archived ones and their certificates. With
 * USER_HOST on, each on their own address: the admin's pages on UI_HOST, the users' page on USER_HOST.
 */
export async function guiSession(req: Request): Promise<Session | Response> {
  const session = pageSession(req)
  if (!session) return redirect('/login')
  const url = new URL(req.url)
  if (session.role === 'admin') return isUserHost(req.headers.get('host')) ? redirect(`${publicUrl()}${url.pathname}${url.search}`) : session
  if (onAdvancedConsole(req.headers.get('host')) && ADVANCED_PAGES.test(url.pathname)) return session
  if (onUserConsole(req.headers.get('host'))) return USER_PAGES.has(url.pathname) ? session : redirect('/')
  return onAdminHost(req) ? redirect(`${userUrl()}/`) : headlessPage(session.sub, !!await executor().call(systemCaller('backup'), 'backup.config', {}))
}

/** backups: on on the server (a link to the owners' Backups page) */
export function headlessPage(sub: string, backups: boolean): Response {
  const name = brandTitle()
  const url = escapeHtml(userUrl())
  const line = (s: string) => `<div class="copy-line"><code>${s}</code></div>`
  return html(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name ? escapeHtml(name) : 'Purgatorium'}</title><link rel="stylesheet" href="/assets/style.css">
${faviconTag()}</head>
<body class="login">
<div class="heat"></div>
<div class="card headless">
  ${logoImg(56, 'logo')}
  ${name ? `<h1>${escapeHtml(name)}</h1>` : ''}
  <p class="muted">Signed in as ${escapeHtml(sub)}. ${userConsole() ? `Your sandboxes are in <a href="${escapeHtml(publicUrl())}/">the console</a>, and in Claude Code:` : 'Your sandboxes live in Claude Code: there is nothing more to do here.'}</p>
  <ol>
    <li>Once on this computer, in a terminal:
      ${line('claude plugin marketplace add p9m-team/p9m')}
      ${line('claude plugin install p9m@p9m')}</li>
    <li>In Claude Code, in your project's folder, for a new sandbox:
      ${line(`/p9m:init ${url}`)}
      or for one you already have: ${line(`/p9m:init ${url} &lt;name&gt;`)}</li>
    <li>Approve in the browser page it opens, then paste the code it shows into Claude Code.</li>
  </ol>${backups ? '\n  <p><a href="/backups">Backups of your sandboxes</a></p>' : ''}
  <form method="post" action="/logout"><button>Sign out</button></form>
</div>
${aboutFoot()}
<script src="/assets/embers.js" defer></script>
</body></html>`)
}
