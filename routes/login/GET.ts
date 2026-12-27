import { escapeHtml, html, pageSession, redirect } from '../../services/ui/layout'
import { aboutFoot } from '../../services/ui/aboutFoot'
import { shownNow } from '../../services/login/context'
import { login } from '../../services/login/index'
import { capacityHtml, loginCapacity } from '../../services/loginCapacity'
import { CERTIFICATE_TEXT, CERTIFICATE_TITLE } from '../../services/ui/certificatePage'
import { brandTitle, faviconTag, logoImg } from '../../services/ui/brand'
import { isUserHost, userUrl } from '../../services/userHost'
import { audited } from '../../services/audit/audited'

export default audited('GET login', async (req: Request): Promise<Response> => {
  if (pageSession(req)) return redirect('/')
  const certificate = await login().call('certificates.check', shownNow())
  if (certificate.required && certificate.owner === null) return needsCertificate()
  const { oidc, provider, adminLogin } = await login().call('info', {})
  const error = new URL(req.url).searchParams.get('error')
  // Signing in as anybody else would only be refused at the end
  const whose = certificate.required ? `<p class="muted">This browser sent the certificate of <strong>${escapeHtml(certificate.owner!)}</strong>, so only that account can sign in. For another account close all windows of the browser and open this page again: it asks which certificate to use.</p>` : ''
  // Off (the default): the form is not there at all; nor on the users' address (USER_HOST), the admin's is UI_HOST
  const adminEnabled = adminLogin && !isUserHost(req.headers.get('host'))
  const capacity = capacityHtml(await loginCapacity.get())
  const name = brandTitle()
  return html(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in${name ? ` — ${escapeHtml(name)}` : ''}</title><link rel="stylesheet" href="/assets/style.css">
${faviconTag()}</head>
<body class="login">
<div class="heat"></div>
<div class="card">
  ${logoImg(56, 'logo')}
  ${name ? `<h1>${escapeHtml(name)}</h1>` : ''}
  <p class="muted">Your own Docker sandboxes.</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
  ${whose}
  ${capacity}
  ${oidc ? `<a class="primary wide" href="/auth/oidc">Sign in with ${escapeHtml(provider)}</a>` : ''}
  ${adminEnabled ? `<details${oidc ? '' : ' open'}><summary>Administrator sign-in</summary>
  <form method="post" action="/login">
    <label>Username<input name="username" autocomplete="username" required></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    <button class="primary wide">Sign in</button>
  </form></details>` : ''}
  ${oidc ? claudeCodeHint() : ''}
  ${!oidc && !adminEnabled ? '<p class="error">No sign-in method is on: set up OIDC, or for the admin ADMIN_LOGIN=on.</p>' : ''}
</div>
${aboutFoot()}
<script src="/assets/embers.js" defer></script>
</body></html>`)
})

/** To a browser without a valid certificate, when the console asks for one: how to get in, and nothing about this server */
const needsCertificate = () => html(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>A certificate is needed</title><link rel="stylesheet" href="/assets/style.css">
${faviconTag()}</head>
<body class="login">
<div class="card">
  <h1>${CERTIFICATE_TITLE}</h1>
  ${CERTIFICATE_TEXT}
  <p class="muted">Are you the administrator, and have none that works? The documentation says how to turn this off at the server (Web UI, Certificates).</p>
</div>
</body></html>`)

/** For users with Claude Code, and for their agent that reads this page: the plugin, from its official marketplace, and
 *  the command that ties a project to a sandbox here (with this server's users' address) */
function claudeCodeHint(): string {
  return `<details class="agents"><summary>Using Claude Code?</summary>
  <p>Install the Purgatorium plugin once, in a terminal:</p>
  <pre class="code">claude plugin marketplace add p9m-team/p9m
claude plugin install p9m@p9m</pre>
  <p>Then start Claude Code again (one already running does not see the plugin), in your project's folder:</p>
  <pre class="code">/p9m:init ${escapeHtml(userUrl())}</pre>
  <p class="muted">It signs you in here and gets the project a sandbox.</p>
  <p class="muted"><em>Unknown command: /p9m:init</em>? Run <code>claude plugin list</code>: <code>p9m@p9m</code> should be
  <em>Scope: user</em> and <em>enabled</em>; if not, <code>claude plugin install p9m@p9m --scope user</code>.</p>
  </details>`
}
