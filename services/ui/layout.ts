import { X509Certificate } from 'node:crypto'
import type { Session } from '../session'
import { provedOf } from '../login/context'
import { publicPorts, publicScheme, usualPorts } from '../publicPorts'
import { publicUrl } from '../publicUrl'
import { userConsoleMode, userUrl } from '../userHost'
import { sandboxPrefix } from '../naming'
import { repoInfo, type RepoInfo } from '../repoInfo'
import { archiveKeepDays } from '../archiveKeep'
import { strictCa } from '../consoleTls'
import { viewOf, canSwitchView, themeOf } from '../userPrefs'
import { recordSeen } from '../userStats'
import { brandTitle, faviconTag, githubLinkEnabled, logoImg, titleSuffix } from './brand'
import { escapeHtml, html } from './html'

export { escapeHtml, html }

/** The browser session of a page's request, as the login service knows it (login/context.ts); at: when it was asked (ms). Throws LoginDownError */
export function pageSession(req: Request): (Session & { at: number }) | null {
  const p = provedOf(req)
  return p?.session ? { sub: p.principal.sub, role: p.principal.role, exp: p.session.exp, at: p.at } : null
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

const STAR_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.75.75 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z"/></svg>'
const FORK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 5.372v.878c0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75v-.878a2.25 2.25 0 1 1 1.5 0v.878a2.25 2.25 0 0 1-2.25 2.25h-1.5v2.128a2.251 2.251 0 1 1-1.5 0V8.5h-1.5A2.25 2.25 0 0 1 3.5 6.25v-.878a2.25 2.25 0 1 1 1.5 0ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Zm6.75.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/></svg>'
const GITHUB_ICON = '<svg class="gh" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>'

const SUN_ICON = '<svg class="sun" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3.2"/><path d="M8 .8v2M8 13.2v2M.8 8h2M13.2 8h2M2.9 2.9l1.4 1.4M11.7 11.7l1.4 1.4M2.9 13.1l1.4-1.4M11.7 4.3l1.4-1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
const MOON_ICON = '<svg class="moon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 10.2A6 6 0 0 1 5.8 2.5a6 6 0 1 0 7.7 7.7Z"/></svg>'

/** `<html>` with the theme the account chose; without one the stylesheet follows the device (prefers-color-scheme). */
export function htmlTag(sub: string | null): string {
  const theme = sub ? themeOf(sub) : null
  return `<html lang="en"${theme ? ` data-theme="${theme}"` : ''}>`
}

/** 1234 → 1.2k, 12345 → 12k */
export function shortCount(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
}

/** The GitHub repo card in the app bar, before light / dark: repo name, stars, forks (once fetched) and the version. */
export function repoBadge(info: RepoInfo): string {
  const stats = [
    info.stars !== null ? `<span title="${info.stars} stars">${STAR_ICON}${shortCount(info.stars)}</span>` : '',
    info.forks !== null ? `<span title="${info.forks} forks">${FORK_ICON}${shortCount(info.forks)}</span>` : '',
    info.version ? `<span>v${escapeHtml(info.version)}</span>` : '',
  ].join('')
  return `<a class="repo-badge" href="${info.url}" target="_blank" rel="noopener" title="Purgatorium on GitHub">${GITHUB_ICON}<span class="meta"><span class="name">${info.repo}</span>${stats ? `<span class="stats">${stats}</span>` : ''}</span></a>`
}

/** Next to the repo card, for the admin: a newer release of the running series, else of a later series (quieter:
 *  its upgrade notes may ask for more than a pull). Links to the release notes. */
export function updateNotice(info: RepoInfo): string {
  const v = info.updates.patch ?? info.updates.next
  if (!v) return ''
  const later = !info.updates.patch
  const title = later ? `Purgatorium ${v} is out: read its upgrade notes first` : `Purgatorium ${v} is out: see the release notes for the upgrade`
  return `<a class="update-notice${later ? ' later' : ''}" href="${info.url}/releases/tag/v${escapeHtml(v)}" target="_blank" rel="noopener" title="${title}">v${escapeHtml(v)} ${later ? 'out' : 'available'}</a>`
}

export type View = 'overview' | 'mine' | 'all' | 'archived' | 'tokens' | 'keys' | 'ssh-keys' | 'certificates' | 'audit' | 'egress'

// The rail's icons: 20 px strokes in the text colour
const icon = (d: string) => `<svg class="rail-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const RAIL_ICONS = {
  overview: icon('<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="11" y="3" width="6" height="6" rx="1"/><rect x="3" y="11" width="6" height="6" rx="1"/><rect x="11" y="11" width="6" height="6" rx="1"/>'),
  mine: icon('<path d="M10 2.5 17 6v8l-7 3.5L3 14V6Z"/><path d="M3 6l7 3.5L17 6M10 9.5v8"/>'),
  all: icon('<path d="M10 2.5 17.5 6.5 10 10.5 2.5 6.5Z"/><path d="m2.5 10 7.5 4 7.5-4M2.5 13.5l7.5 4 7.5-4"/>'),
  archived: icon('<rect x="2.5" y="3.5" width="15" height="4" rx="1"/><path d="M4 7.5v9h12v-9M8 11h4"/>'),
  tokens: icon('<circle cx="6.5" cy="13.5" r="3.5"/><path d="m9 11 8-8M14 6l2 2M12 8l1.5 1.5"/>'),
  keys: icon('<circle cx="6.5" cy="10" r="3.5"/><path d="M10 10h7.5M14 10v3M17 10v2"/>'),
  'ssh-keys': icon('<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="m6 8 2.5 2L6 12M10.5 12.5H14"/>'),
  certificates: icon('<rect x="2.5" y="3.5" width="15" height="10" rx="1.5"/><path d="M5.5 7h5M5.5 10h3"/><circle cx="13.5" cy="11.5" r="2.5"/><path d="m12 13.5-.5 4 2-1.2 2 1.2-.5-4"/>'),
  audit: icon('<path d="M5 2.5h7l3 3v12H5Z"/><path d="M12 2.5v3h3M7.5 9.5h5M7.5 12.5h5M7.5 15.5h3"/>'),
  egress: icon('<path d="M10 17.5V6M5.5 10.5 10 6l4.5 4.5"/><path d="M3.5 2.5h13"/>'),
}
const MENU_ICON = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 5.5h14M3 10h14M3 14.5h14"/></svg>'

/** Up to two letters for the account button: jane.doe@x.io → JD, anna → AN. */
export function initials(sub: string): string {
  const parts = sub.split('@')[0].split(/[._\-\s]+/).filter(Boolean)
  const letters = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? '').slice(0, 2)
  return letters.toUpperCase() || '?'
}

/** The left rail: what Simple hides is marked adv. A user (USER_CONSOLE) has the sandboxes, their
 *  archived ones and their certificates; with advanced also the Overview of theirs, their tokens and SSH keys (All sandboxes, the Audit log, Outgoing traffic are the admin's). */
export function railNav(view: View, role: 'admin' | 'user'): string {
  const item = (href: string, label: string, v: View, adv = false, mark = '') => {
    const on = v === view
    const cls = ['rail-item', adv ? 'adv' : '', on ? 'active' : ''].filter(Boolean).join(' ')
    return `<a class="${cls}" href="${href}"${on ? ' aria-current="page"' : ''} title="${label}">${RAIL_ICONS[v]}<span>${label}${mark}</span></a>`
  }
  if (role !== 'admin' && userConsoleMode() === 'advanced') return `<nav class="rail" data-rail aria-label="Main">
    ${item('/overview', 'Overview', 'overview', true)}
    ${item('/', 'Sandboxes', 'mine')}
    ${item('/archived', 'Archived', 'archived')}
    <div class="rail-sec">Settings</div>
    ${item('/settings/tokens', 'Access tokens', 'tokens', true)}
    ${item('/settings/keys', 'Keys', 'keys')}
    ${item('/settings/ssh-keys', 'SSH keys', 'ssh-keys', true)}
    ${item('/settings/certificates', 'mTLS certificates', 'certificates')}
  </nav>`
  if (role !== 'admin') return `<nav class="rail" data-rail aria-label="Main">
    ${item('/', 'Sandboxes', 'mine')}
    ${item('/archived', 'Archived', 'archived')}
    <div class="rail-sec">Settings</div>
    ${item('/settings/keys', 'Keys', 'keys')}
    ${item('/settings/certificates', 'mTLS certificates', 'certificates')}
  </nav>`
  return `<nav class="rail" data-rail aria-label="Main">
    ${item('/overview', 'Overview', 'overview', true)}
    ${item('/', 'Sandboxes', 'mine')}
    ${item('/admin', 'All sandboxes', 'all')}
    ${item('/archived', 'Archived', 'archived', true)}
    <div class="rail-sec adv">Settings</div>
    ${item('/settings/tokens', 'Access tokens', 'tokens', true)}
    ${item('/settings/keys', 'Keys', 'keys', true)}
    ${item('/settings/ssh-keys', 'SSH keys', 'ssh-keys', true)}
    ${item('/settings/certificates', 'mTLS certificates', 'certificates', true)}
    ${item('/settings/audit', 'Audit log', 'audit', true)}
    ${item('/settings/egress', 'Outgoing traffic', 'egress', true, ' <span class="rail-mark" data-egress-admin-mark hidden></span>')}
  </nav>`
}

/** Above the page title; on the sandbox pages app.js adds the selected sandbox's name after the root. */
export function breadcrumb(view: View): string {
  const parts = {
    mine: '<a href="/" data-crumb-root>Sandboxes</a>',
    all: '<a href="/admin" data-crumb-root>All sandboxes</a>',
    archived: '<span>Archived</span>',
    overview: '<span>Overview</span>',
    tokens: '<span>Settings</span> › <span>Access tokens</span>',
    keys: '<span>Settings</span> › <span>Keys</span>',
    'ssh-keys': '<span>Settings</span> › <span>SSH keys</span>',
    certificates: '<span>Settings</span> › <span>mTLS certificates</span>',
    audit: '<span>Settings</span> › <span>Audit log</span>',
    egress: '<span>Settings</span> › <span>Outgoing traffic</span>',
  }[view]
  return `<nav class="crumbs" data-crumbs aria-label="Breadcrumb">${parts}</nav>`
}

const SHIELD_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5 13.5 3.5v4c0 3.4-2.3 5.9-5.5 7-3.2-1.1-5.5-3.6-5.5-7v-4Z"/><path d="m5.6 8 1.7 1.7 3.2-3.4"/></svg>'

/** The time left until the sign-out, always in view (never in the menu: tests/browser/countdown.mjs); the account button and its menu: the account, Simple | Advanced, About, Sign out. The shield and its
 *  line in the menu are there while the browser comes with a client certificate of the user's (ui/shell.js). */
export function accountMenu(session: Session, mode: 'simple' | 'advanced'): string {
  const modeButton = (m: 'simple' | 'advanced', label: string) =>
    `<button type="button" data-mode-set="${m}" aria-pressed="${m === mode}">${label}</button>`
  return `<div class="account">
    <span class="idle-left" data-idle-left hidden title="Signed out after this long without doing anything"></span>
    <button type="button" class="certificate-mark" data-certificate-mark aria-haspopup="true" hidden>${SHIELD_ICON}</button>
    <button type="button" class="avatar" data-account-toggle aria-haspopup="true" aria-expanded="false" aria-label="Account">${escapeHtml(initials(session.sub))}</button>
    <div class="account-menu" data-account-menu hidden>
      <div class="account-who"><span class="account-sub">${escapeHtml(session.sub)}</span></div>
      <div class="certificate-line" data-certificate-line hidden></div>
      ${canSwitchView(session.role) ? `<div class="account-row"><span class="muted">View</span><span class="mode-switch" role="group" aria-label="View">${modeButton('simple', 'Simple')}${modeButton('advanced', 'Advanced')}</span></div>` : ''}
      <a class="account-link" href="/about" title="License and source code">About</a>
      <form method="post" action="/logout" class="who"><button class="link">Sign out</button></form>
    </div><!--/account-menu-->
  </div>`
}

/** While nobody gets in without a certificate: whose they have to be, as Windows' own list names it. The Connect window's command picks by it */
function strictAttribute(): string {
  const ca = strictCa()
  if (!ca) return ''
  let issuer = ''
  try { issuer = new X509Certificate(ca).subject } catch { /* any of a Purgatorium then */ }
  return ` data-strict="${escapeHtml(issuer)}"`
}

export function renderPage(opts: { title: string; view: View; session: Session; body: string }): string {
  const { title, view, session, body } = opts
  recordSeen(session.sub)
  // For the admin Simple only hides (class adv): the API stays the same. A user's session is held to it (principal.ts),
  // unless USER_CONSOLE=advanced: then, in either view, to what their token may call
  const mode = viewOf(session.sub, session.role)
  const name = brandTitle()
  const brand = name || logoImg(20) ? `<span class="brand">${logoImg(20)}${name ? escapeHtml(name) : ''}</span>` : ''
  return `<!DOCTYPE html>
${htmlTag(session.sub)}
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}${titleSuffix()}</title>
<link rel="stylesheet" href="/assets/style.css">
${faviconTag()}
</head>
<body data-view="${view}" data-mode="${mode}" data-role="${session.role}" data-sub="${escapeHtml(session.sub)}" data-prefix="${escapeHtml(sandboxPrefix())}" data-archive-days="${archiveKeepDays() ?? ''}" data-init-url="${escapeHtml(session.role === 'admin' ? publicUrl() : userUrl())}"${strictAttribute()}${usualPorts() ? '' : ` data-app-protocol="${publicScheme()}:"`}>
<header class="appbar">
  <button type="button" class="rail-toggle" data-rail-toggle aria-label="Menu" aria-expanded="true">${MENU_ICON}</button>
  ${brand}
  <input type="search" class="app-search" data-filter-text placeholder="Search sandboxes" aria-label="Search sandboxes">
  <span class="places" data-places hidden></span>
  ${session.role === 'admin' ? updateNotice(repoInfo()) : ''}
  ${githubLinkEnabled() ? repoBadge(repoInfo()) : ''}
  <button type="button" class="theme-switch" data-theme-toggle title="Light or dark" aria-label="Switch between light and dark">${SUN_ICON}${MOON_ICON}</button>
  ${accountMenu(session, mode)}
</header>
<div class="shell">
${railNav(view, session.role)}
<div class="rail-backdrop" data-rail-backdrop></div>
<main>${breadcrumb(view)}${body}</main>
</div>
<script src="/assets/more.js" defer></script>
<script src="/assets/panel.js" defer></script>
<script src="/assets/audit.js" defer></script>
<script src="/assets/egress.js" defer></script>
<script src="/assets/keys.js" defer></script>
<script src="/assets/details.js" defer></script>
<script src="/assets/shell.js" defer></script>
<script src="/assets/app.js" defer></script>
<script src="/assets/idle.js" defer></script>
</body>
</html>`
}

const TOKEN_DIALOG = `
<dialog data-token-dialog>
  <form method="dialog" data-token-form>
    <h2>New access token</h2>
    <label>Name<input name="name" required maxlength="80" placeholder="laptop agent"></label>
    <label>Access<select name="sandbox" data-token-sandbox><option value="">All my sandboxes</option></select></label>
    <small class="muted">A token for one sandbox can use and change only that sandbox; it cannot create or delete sandboxes or manage tokens.</small>
    <label>Expires<select name="expires_in"><option value="30d">in 30 days</option><option value="90d" selected>in 90 days</option><option value="never">never</option></select></label>
    <p class="error" data-token-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="create">Create</button></div>
  </form>
</dialog>
<dialog data-token-created>
  <h2>Copy this token now</h2>
  <p class="muted">It will not be shown again.<span data-created-scope></span></p>
  <div class="copy"><code data-created-token></code><button data-copy>Copy</button><button data-download-env>Download p9m.env</button></div>
  <p class="muted">For a coding agent: save p9m.env in your project folder (keep it out of git) and tell the agent: <em>Deploy this app to my Purgatorium sandbox — settings in p9m.env.</em></p>
  <form method="dialog"><div class="actions"><button class="primary">Done</button></div></form>
</dialog>`

// Let your agent deploy, the same in both views: the Claude Code plugin (installed once, then /p9m:init approved in the browser),
// or a zip for other agents (a new token for the sandbox, its Docker client keys and a README); Advanced adds Options
const EXPORT_DIALOG = `
<dialog data-export-dialog>
  <form method="dialog" data-export-form>
    <h2>Let your agent deploy</h2>
    <section class="agent-way" data-way="strict" hidden>
      <h3>Connect a project</h3>
      <p class="muted">This server lets nobody in without a client certificate, so an agent needs one too. Run a command in a terminal, in your project's folder: it makes a <code>.p9m</code> folder there, with a new token and a certificate for this sandbox alone. Git leaves it out, and its README says how an agent uses it. The certificate opens the sandbox's Docker too.</p>
      <div class="actions"><button type="button" class="primary" data-project-command>Get the command</button></div>
      <div data-project-commands hidden>
        <p>macOS, Linux, Git Bash:</p>
        <div class="copy-line"><code data-project-sh></code><button type="button" class="link" data-copy-from="code">Copy</button></div>
        <p>Windows, in PowerShell or the Command Prompt:</p>
        <div class="copy-line"><code data-project-windows></code><button type="button" class="link" data-copy-from="code">Copy</button></div>
        <p class="muted">It works once, for 5 minutes. Whoever runs it first gets the folder: send it to nobody.</p>
      </div>
    </section>
    <section class="agent-way" data-way="claude">
      <h3>Claude Code <small class="muted">recommended</small></h3>
      <ol>
        <li>Once on this computer, in a terminal (in VS Code: Terminal → New Terminal):
          <div class="copy-line"><code>claude plugin marketplace add p9m-team/p9m</code><button type="button" class="link" data-copy-from="code">Copy</button></div>
          <div class="copy-line"><code>claude plugin install p9m@p9m</code><button type="button" class="link" data-copy-from="code">Copy</button></div>
          <details class="plugin-other"><summary>In Claude Code instead:</summary>
            <div class="copy-line"><code>/plugin marketplace add p9m-team/p9m</code><button type="button" class="link" data-copy-from="code">Copy</button></div>
            <div class="copy-line"><code>/plugin install p9m@p9m</code><button type="button" class="link" data-copy-from="code">Copy</button></div>
          </details></li>
        <li>In Claude Code, in your project's folder, paste this, then approve in the browser page it opens:
          <div class="copy-line"><code data-init-cmd></code><button type="button" class="primary" data-copy-from="[data-init-cmd]">Copy</button></div></li>
      </ol>
    </section>
    <section class="agent-way" data-way="other">
      <h3>Other agents <small class="muted">Codex, Cursor…</small></h3>
      <p class="muted">Download the zip below, then tell your agent: <em>set up the p9m zip from my Downloads in this project and deploy</em>. It holds a token and keys: the agent puts them in a <code>.p9m</code> folder that git leaves out.</p>
    </section>
    <details class="adv export-options"><summary>Options</summary>
      <p class="muted">For the zip and Copy as .env. The zip holds a <code>.p9m</code> folder for your project's folder: a new token for this sandbox, its Docker client keys and a README with the commands; its own .gitignore keeps it out of git.</p>
      <label>Token name<input name="name" maxlength="80" placeholder="laptop agent"></label>
      <label>Expires<select name="expires_in" data-export-expiry><option value="30d">in 30 days</option><option value="90d" selected>in 90 days</option><option value="never">never</option></select></label>
      <label class="check"><input type="checkbox" name="no_docker"> Without the Docker keys (the zip: p9m.env and the README only)</label>
      <div class="actions"><button type="button" data-copy-env>Copy as .env</button><small class="muted">p9m.env with a new token, to the clipboard</small></div>
    </details>
    <p class="muted" data-export-needs-certs hidden>This sandbox has no Docker access yet: enable it (the sandbox restarts, ~30 s) to include the Docker keys, or export without them.</p>
    <p class="muted" data-export-progress hidden></p>
    <p class="error" data-export-error hidden></p>
    <div class="actions">
      <button value="cancel" formnovalidate>Cancel</button>
      <button value="plain" data-export-plain hidden>Export without Docker access</button>
      <button class="primary" value="enable" data-export-enable hidden>Enable Docker access and export</button>
      <button class="primary" value="download" data-export-download>Download</button>
    </div>
  </form>
</dialog>
<dialog data-env-dialog>
  <h2>p9m.env</h2>
  <p class="muted">Copy this into a <code>p9m.env</code> file in your project (keep it out of git): it holds a new token for this sandbox.</p>
  <textarea data-env-text readonly rows="8" style="width:100%;font:12px ui-monospace,Consolas,monospace"></textarea>
  <form method="dialog"><div class="actions"><button class="primary">Done</button></div></form>
</dialog>`

// Asks before Archive / Revoke. Not the browser's confirm(): that can be switched off or missing
// (embedded browsers), and then answers Cancel at once without showing anything.
// Wake at the running limit: the owner picks which running sandbox sleeps instead
const SWAP_DIALOG = `
<dialog data-swap-dialog>
  <form method="dialog" data-swap-form>
    <h2>Running limit reached</h2>
    <p data-swap-text></p>
    <div data-swap-options></div>
    <p class="error" data-swap-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="swap" data-swap-ok>Sleep it and wake</button></div>
  </form>
</dialog>`

// Allow on the Outgoing tab and the admin's page (ui/egress.js fills it: a port for a name, until removed or 1 hour), and
// Make these the allow list (the entries, before they are saved)
const EGRESS_DIALOG = `
<dialog data-egress-dialog>
  <form method="dialog" data-egress-form>
    <div data-egress-dialog-body></div>
    <p class="error" data-egress-dialog-error role="alert" hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok" data-egress-dialog-ok>Allow</button></div>
  </form>
</dialog>`

const CONFIRM_DIALOG = `
<dialog data-confirm-dialog>
  <form method="dialog">
    <p data-confirm-text></p>
    <div class="actions"><button value="cancel">Cancel</button><button class="danger" value="ok" data-confirm-ok>OK</button></div>
  </form>
</dialog>`

export const OVERVIEW_BODY = `
<div class="ov">
  <div class="ov-head"><h1>Overview</h1><span class="muted" data-ov-scope></span></div>
  <div data-overview><p class="muted">Loading…</p></div>
  <section id="hub-feed" hidden><h2>Hub feed</h2>
    <p class="muted">An RSS link for Slack, Teams, Linkwarden or an RSS reader. Creating a new one ends the old link.</p>
    <button id="hub-feed-new">Create feed link</button> <code id="hub-feed-url"></code></section>
</div>${CONFIRM_DIALOG}`

/** The port of the sandboxes' TCP addresses */
const TCP_PORT = publicPorts().https

export const SANDBOX_VIEW_BODY = `
<section>
  <div class="list" data-list>
    <div class="list-head"><h1 data-title tabindex="-1"></h1><span class="muted quota" data-quota></span></div>
    <div class="list-toolbar">
      <button class="primary" data-new>+ New sandbox</button>
      <span class="filters" data-filters hidden><select data-filter-status aria-label="Status"><option value="">All statuses</option><option value="running">running</option><option value="exited">asleep</option><option value="deep_sleep">deep sleep</option></select></span>
      <span class="picked" data-picked role="group" aria-label="The selected sandboxes" hidden><span data-picked-count></span><button type="button" data-group="start">Wake</button><button type="button" data-group="stop">Sleep</button><button type="button" data-group="deep-sleep">Deep sleep</button><button type="button" class="danger" data-group="delete">Archive…</button><button type="button" class="link" data-picked-none>Clear</button></span>
    </div>
    <p class="picked-result" data-picked-result role="status" hidden></p>
    <table class="grid"><thead data-head></thead><tbody data-rows><tr><td class="muted">Loading…</td></tr></tbody></table>
  </div>
  <div class="details" data-details hidden><button type="button" class="details-back" data-details-back>← Back</button><div class="panel" data-panel></div></div>
</section>
<div class="egress-notice" data-egress-notice role="status" aria-live="polite" hidden></div>
<dialog data-new-dialog class="wide">
  <form method="dialog" data-new-form>
    <h2>New sandbox</h2>
    <label>Title <small class="muted">optional, for you: what it is for; its name comes from Purgatorium</small><input name="title" maxlength="120" autocomplete="off" placeholder="Webshop, test"></label>
    <label class="adv">Runtime<select name="runtime" data-runtimes></select></label>
    <label>Template<select name="template" data-templates></select></label>
    <small class="muted" data-vm-hint hidden>VM sandboxes start empty: no Docker stack.</small>
    <details class="adv" data-compose-section><summary>Starter stack <small class="muted">what the template starts inside the sandbox, as it is; add your own apps afterwards</small></summary>
      <pre class="code" data-compose-view aria-label="Starter stack"></pre>
    </details>
    <details class="adv"><summary>Advanced</summary>
      <label>Sleep after no traffic for<input name="idle_timeout" value="30m" pattern="([1-9][0-9]*(s|m|h|d)|0|off)"></label>
      <label>Deep sleep after asleep for<input name="deep_sleep_after" value="7d" pattern="([1-9][0-9]*(m|h|d)|0|off)"></label>
      <label>CPUs<input name="cpus" inputmode="decimal" placeholder="2"></label>
      <label>Memory<input name="memory" placeholder="4g"></label>
      <small class="muted" data-resource-hint></small>
      <label>Extra SSH public keys <small class="muted">this sandbox only, one per line; your <a href="/settings/ssh-keys">SSH keys</a> always get in</small>
        <textarea name="ssh_keys" rows="3" spellcheck="false" autocomplete="off" placeholder="ssh-ed25519 AAAA… agent@ci"></textarea></label>
      <label class="check"><input type="checkbox" name="create_inner_stack" checked> Deploy the template's stack</label>
    </details>
    <p class="error" data-new-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="create">Create</button></div>
  </form>
</dialog>
<dialog data-caption-dialog>
  <form method="dialog" data-caption-form>
    <h2>Title of <span data-caption-name></span></h2>
    <label>Title<input name="title" maxlength="120" autocomplete="off" placeholder="Webshop, test"></label>
    <small class="muted">At most 60 characters; empty for none. Only what people see: its addresses and commands keep its name, and nothing restarts.</small>
    <p class="error" data-caption-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="save">Save</button></div>
  </form>
</dialog>
<dialog data-sleep-dialog>
  <form method="dialog" data-sleep-form>
    <h2>Sleep settings</h2>
    <label>Sleep after no traffic for<input name="idle_timeout" required pattern="([1-9][0-9]*(s|m|h|d)|0|off)"></label>
    <small class="muted">e.g. 30m, 2h or 1d; 0 or off = never. A running sandbox's apps are unreachable for a few seconds while this is applied.</small>
    <label>Deep sleep after asleep for<input name="deep_sleep_after" required pattern="([1-9][0-9]*(m|h|d)|0|off)"></label>
    <small class="muted">e.g. 7d or 12h; 0 or off = never</small>
    <p class="error" data-sleep-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="save">Save</button></div>
  </form>
</dialog>
<dialog data-resource-dialog>
  <form method="dialog" data-resource-form>
    <h2>Resources</h2>
    <label>CPUs<input name="cpus" required inputmode="decimal"></label>
    <label>Memory<input name="memory" required placeholder="4g"></label>
    <small class="muted" data-resource-ceiling></small>
    <div data-disk-field hidden><label>Disk<input name="disk" placeholder="20g"></label>
    <small class="muted" data-disk-limit-kind></small></div>
    <p class="error" data-resource-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="save">Save</button></div>
  </form>
</dialog>
<dialog data-connect-dialog class="wide">
  <h2>Connect to <code data-connect-host></code></h2>
  <p class="muted small">TLS only, on port ${TCP_PORT}. The service's own login protects it (a Postgres password, Redis AUTH…). A sandbox without web traffic still falls asleep after its idle timeout, which drops open connections; the next connection wakes it.</p>
  <p class="small" data-connect-login hidden></p>
  <p class="small" data-connect-certificate hidden>This server lets nobody in without a client certificate, here too. The commands read it from <code>~/client.pem</code>, a file that only you can read (<code>chmod 600</code>). It has to be your own, or one for a program in this sandbox: <a href="/settings/certificates">mTLS certificates</a> → <b>New certificate</b> → <b>Create a file</b>, and there the <code>.pem</code>.</p>
  <div data-connect-kind="postgres" hidden><h3>Postgres</h3><pre class="code" data-connect-psql></pre></div>
  <div data-connect-kind="redis" hidden><h3>Redis</h3><pre class="code" data-connect-redis></pre>
    <p class="muted small">Add <code>--insecure</code> if the server uses a self-signed certificate.</p></div>
  <div data-connect-kind="ssh" hidden><h3>SSH</h3><pre class="code" data-connect-ssh-cmd></pre>
    <h3>SSH (~/.ssh/config)</h3><pre class="code" data-connect-ssh></pre>
    <p class="muted small">Needs <code>openssl</code> next to <code>ssh</code>; on Windows use this instead:</p>
    <h3>SSH on Windows</h3>
    <p class="small" data-connect-certificate hidden>Here your certificate comes from Windows, not from that file: open its <code>.p12</code> file on this computer once, as for the browser. One for a program is not there: with that one use WSL and the commands above.</p>
    <p class="muted small">Once, in PowerShell:</p><pre class="code" data-connect-ssh-win-get></pre>
    <p class="muted small">In <code>~/.ssh/config</code>:</p><pre class="code" data-connect-ssh-win></pre>
    <p class="muted small">Then:</p><pre class="code" data-connect-ssh-win-cmd></pre></div>
  <h3>Any TLS client</h3><pre class="code" data-connect-openssl></pre>
  <div class="actions"><form method="dialog"><button class="primary">Close</button></form></div>
</dialog>
<dialog data-compose-dialog class="wide">
  <h2>Starter stack of <span data-compose-name></span></h2>
  <p class="muted small">What Purgatorium deployed into the sandbox when it was created. Stacks you deployed yourself are in Portainer.</p>
  <pre class="code" data-compose-text>Loading…</pre>
  <p class="muted small">Secrets are masked (•••).</p>
  <div class="actions"><button data-compose-copy>Copy</button><form method="dialog"><button class="primary">Close</button></form></div>
</dialog>${TOKEN_DIALOG}${EXPORT_DIALOG}${CONFIRM_DIALOG}${SWAP_DIALOG}${EGRESS_DIALOG}`

export const KEYS_VIEW_BODY = `
<section class="tokens">
  <div class="list-head"><h1>Keys</h1><button class="primary" data-new-key>New key</button></div>
  <p class="muted">Tokens and passwords your sandboxes may use. A sandbox never has a token: Purgatorium puts it on outside, at the address you give. Kept encrypted on the server; nobody is shown one again.</p>
  <p class="warn" data-keys-warn hidden></p>
  <p class="error" data-keys-error role="alert" hidden></p>
  <table class="grid keys-grid"><thead><tr><th>Name</th><th>What for</th><th>Sandboxes</th><th>Last used</th><th></th></tr></thead><tbody data-key-rows><tr><td class="muted" colspan="5">Loading…</td></tr></tbody></table>
</section>
<dialog class="wide" data-key-dialog><form data-key-form autocomplete="off"></form></dialog>${CONFIRM_DIALOG}`

export const SSH_KEYS_VIEW_BODY = `
<section class="tokens">
  <div class="list-head"><h1>SSH keys</h1></div>
  <p class="muted">Your public keys let you into your sandboxes as root: <code>ssh root@&lt;sandbox&gt;-shell-tcp.&lt;domain&gt;</code> through port ${TCP_PORT} (Connect… in a sandbox's panel). Adding or deleting a key takes effect at once.</p>
  <table class="grid"><thead data-ssh-key-head></thead><tbody data-ssh-key-rows><tr><td class="muted" colspan="5">Loading…</td></tr></tbody></table>
  <form data-ssh-key-form>
    <h2>Add a key</h2>
    <label>Name <small class="muted">optional; defaults to the key's comment</small><input name="name" maxlength="80" placeholder="laptop"></label>
    <label>Public key <small class="muted">the contents of e.g. ~/.ssh/id_ed25519.pub</small><textarea name="key" rows="3" required spellcheck="false" placeholder="ssh-ed25519 AAAA… me@laptop"></textarea></label>
    <p class="error" data-ssh-key-error hidden></p>
    <div class="actions"><button class="primary">Add key</button></div>
  </form>
</section>${CONFIRM_DIALOG}`

export const ARCHIVED_VIEW_BODY = `
<section class="tokens">
  <div class="list-head"><h1>Archived sandboxes</h1><span class="muted" data-archive-total></span></div>
  <p class="muted">Deleting a sandbox puts its settings and data here. They take up disk space until you delete them for good.${archiveKeepDays() === null ? ' None goes by itself.' : ` The server deletes each by itself on the day in the list, ${archiveKeepDays()} days after it was archived or later.`}</p>
  <div class="picked" data-archive-picked hidden><span data-archive-picked-count></span> <button class="danger" data-archive-delete-picked>Delete…</button> <button class="link" data-archive-picked-none>Clear</button></div>
  <p class="picked-result" data-archive-result role="status" hidden></p>
  <table class="grid"><thead data-archive-head></thead><tbody data-archive-rows><tr><td class="muted">Loading…</td></tr></tbody></table>
</section>
<dialog data-archive-dialog>
  <form method="dialog" data-archive-form>
    <h2>Delete <span data-archive-name></span> for good</h2>
    <p data-archive-one>Its settings and data (<span data-archive-size></span>, archived <span data-archive-at></span>) are deleted. Nobody can bring them back.</p>
    <div data-archive-several><ul class="several" data-archive-names></ul><p>Their settings and data (<span data-archive-sizes></span>) are deleted. Nobody can bring them back.</p></div>
    <p class="warn" data-archive-parts hidden>This sandbox was not removed at the first try, so its data may be in two archives. Each may have what the other lacks: do not take one for a copy of the other.</p>
    <p class="warn" data-archive-parts-several hidden>One marked (in parts) was not removed at the first try, so its data may be in two archives. Each may have what the other lacks.</p>
    <label class="check" data-archive-images hidden><input type="checkbox" name="images"> <span data-archive-images-text></span></label>
    <label class="check" data-archive-backups hidden><input type="checkbox" name="backups"> <span data-archive-backups-text></span></label>
    <label><span><span data-archive-ask></span> <strong data-archive-type></strong></span><input name="name" required maxlength="100" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
    <p class="error" data-archive-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="danger" value="delete">Delete for good</button></div>
  </form>
</dialog>`

export const CERTIFICATES_VIEW_BODY = `
<section class="tokens">
  <div class="list-head"><h1>mTLS certificates</h1><button class="primary" data-new-certificate>+ New certificate</button></div>
  <p class="muted">A client certificate is for one device of one user, and is valid for a year. It opens everything that user may open, or only the apps of one sandbox: then it can be given to a guest. One for a program or an agent works in one sandbox.</p>
  <div data-certificate-switch hidden>
    <fieldset data-certificate-levels><legend>Does the server ask for a certificate?</legend><div data-certificate-choices></div></fieldset>
    <p class="muted" data-certificate-note hidden></p>
    <p class="muted" data-certificate-back hidden>No certificate works any more? On the server, in the install directory: <code></code></p></div>
  <table class="grid"><thead data-certificate-head></thead><tbody data-certificate-rows><tr><td class="muted">Loading…</td></tr></tbody></table>
  <div data-invitations hidden>
    <h2>Open invitations</h2>
    <p class="muted">Links that nobody has used yet. Each gives one certificate, once.</p>
    <table class="grid"><thead data-invitation-head></thead><tbody data-invitation-rows></tbody></table>
  </div>
</section>
<dialog data-certificate-dialog>
  <form method="dialog" data-certificate-form>
    <h2>New certificate</h2>
    <label>For<select name="kind"><option value="">A device of a user: it opens everything</option><option value="guest">A guest: the apps of one sandbox</option><option value="program">A program or an agent, in one sandbox</option></select></label>
    <label data-certificate-sandbox hidden>Sandbox<select name="sandbox"></select></label>
    <label>Name <small class="muted">of the device or the program</small><input name="name" required maxlength="40" placeholder="phone"></label>
    <p class="muted" data-certificate-guest hidden>For a guest: with it the <code>public</code> apps of this sandbox open, and those with <code>p9m.access: certificate</code>, without signing in. Not the console, nor another sandbox. <a href="https://csakaszamok.github.io/p9m/latest/app-access/#with-a-certificate" target="_blank" rel="noopener">More</a></p>
    <p class="muted" data-certificate-program hidden>It counts only together with an access token limited to this sandbox, one of the sandbox's owner, and in the registry also with the sandbox's registry password. It opens the apps a guest's opens. Not the console, nor another sandbox. <a href="https://csakaszamok.github.io/p9m/latest/web-ui/#programs" target="_blank" rel="noopener">More</a></p>
    <label data-certificate-owner hidden>User <small class="muted">you, or the e-mail address of another user</small><input name="owner" maxlength="320" autocomplete="off" spellcheck="false"></label>
    <p class="muted" data-certificate-how><strong>Invitation link:</strong> open it on the device. It shows the steps for Windows, Mac, iPhone and Android, and gives the certificate. <strong>File:</strong> you get the file here, and put it on the device yourself.</p>
    <p class="error" data-certificate-error hidden></p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button value="create">Create a file</button><button class="primary" value="invite">Invitation link</button></div>
  </form>
</dialog>
<dialog data-invitation-created>
  <h2>Send this link</h2>
  <p class="muted">It is for <strong data-invitation-for></strong>, works once, and until <span data-invitation-until></span>. It will not be shown again.</p>
  <div class="copy"><code data-invitation-link></code><button data-invitation-copy>Copy</button></div>
  <p class="muted">Whoever opens it first can take the certificate: send it only to that person, in a private message.</p>
  <form method="dialog"><div class="actions"><button>Done</button></div></form>
</dialog>
<dialog data-certificate-created>
  <h2>Save this certificate now</h2>
  <p class="muted">Neither the file nor its password will be shown again. It is for <strong data-certificate-for></strong>.</p>
  <div data-certificate-p12>
  <p><button class="primary" data-certificate-download>Download the file</button></p>
  <p class="muted">The device asks for this password when you open the file there:</p>
  <div class="copy"><code data-certificate-password></code><button data-certificate-copy>Copy</button></div>
  <p class="muted">Whoever has both the file and the password has the certificate: do not send them together. Delete the file once it is on the device.</p>
  </div>
  <details data-certificate-pem-part><summary>For a program</summary>
    <p data-certificate-too-much>This one opens everything its user may open. For a program that works in one sandbox make a certificate for a program instead.</p>
    <p class="muted">curl, Docker, MCP and scripts read this form. It has no password: whoever has the file has the certificate. <a href="https://csakaszamok.github.io/p9m/latest/web-ui/#programs" target="_blank" rel="noopener">How a program uses it</a></p>
    <p><button type="button" data-certificate-pem>Download for a program (.pem)</button></p>
  </details>
  <form method="dialog"><div class="actions"><button>Done</button></div></form>
</dialog>${CONFIRM_DIALOG}`

export const TOKENS_VIEW_BODY = `
<section class="tokens">
  <div class="list-head"><h1>Access tokens</h1><button class="primary" data-new-token>+ New token</button></div>
  <p class="muted">Give a token to your own agents: they act on the API as you (<code>Authorization: Bearer p9m_…</code>). A token can be limited to one sandbox.</p>
  <table class="grid"><thead data-token-head></thead><tbody data-token-rows><tr><td class="muted">Loading…</td></tr></tbody></table>
</section>${TOKEN_DIALOG}${EXPORT_DIALOG}${CONFIRM_DIALOG}`

// The admin's audit log (ui/audit.js): the filter is in the address, so a filtered view can be linked. From and To are
// days in UTC, as GET /audit reads them; the table's times are the browser's
export const AUDIT_VIEW_BODY = `
<section class="audit">
  <div class="list-head audit-head"><h1>Audit log</h1>
    <span class="audit-check" title="Each event carries the hash of the one before it, so a changed, removed or inserted event breaks the chain. Checked when this page opens."><span class="audit-check-label">Log integrity:</span> <span class="audit-chain muted" data-audit-chain role="status">checking the chain…</span> <button type="button" class="link" data-audit-retry hidden>Retry</button></span>
    <span class="audit-export"><span class="muted">Export</span> <a href="/audit/export?format=jsonl" data-audit-export="jsonl" download>JSONL</a> <a href="/audit/export?format=csv" data-audit-export="csv" download>CSV</a></span>
  </div>
  <p class="muted">Who did what, newest first. A row opens the whole event. A field finds any part of the value; in "quotes", the whole. From and To are days in UTC; times below are yours. IDs run without gaps: one missing between two rows is filtered out.</p>
  <details class="audit-auditors">
    <summary>For auditors</summary>
    <p>The log records who got access and who lost it, who moved data, who changed a sandbox, and what was refused. Each event is chained to the one before it by a hash, so a later change shows (<em>Log integrity</em>, above). It can serve as evidence in an ISO 27001, SOC 2 or NIS2 audit; it does not make your company compliant by itself.</p>
    <p>For a complete export, clear the filter and check <em>Show views of the audit log</em> first: the export holds what the filter lets through.</p>
    <p><a href="https://csakaszamok.github.io/p9m/latest/audit-log/#for-an-audit" target="_blank" rel="noopener">Control by control</a> · <a href="https://csakaszamok.github.io/p9m/latest/audit-log/#what-is-recorded" target="_blank" rel="noopener">What is recorded</a> · <a href="https://csakaszamok.github.io/p9m/latest/audit-log/#what-is-not-recorded" target="_blank" rel="noopener">What is not</a> · <a href="https://csakaszamok.github.io/p9m/latest/audit-log/#checking-the-chain" target="_blank" rel="noopener">Checking the chain yourself</a></p>
  </details>
  <form class="audit-filter" data-audit-filter>
    <label>From<input type="date" name="from"></label>
    <label>To<input type="date" name="to"></label>
    <label>Who<input name="actor" placeholder="any part: anna, admin" autocomplete="off" spellcheck="false"></label>
    <label>Action<input name="action" placeholder="any part: token, delete" autocomplete="off" spellcheck="false"></label>
    <label>Target<input name="target" placeholder="any part: shop" autocomplete="off" spellcheck="false"></label>
    <label>IP<input name="ip" placeholder="any part: 203.0" autocomplete="off" spellcheck="false"></label>
    <label>Outcome<select name="outcome"><option value="">any</option><option value="ok">ok</option><option value="denied">denied</option><option value="failed">failed</option></select></label>
    <label class="check" title="Successful reads and checks of the log itself. They are always recorded; refused ones and exports always show."><input type="checkbox" name="views" value="show">Show views of the audit log</label>
    <div class="actions"><button class="primary">Show</button><button type="button" data-audit-clear title="Empties the filter. The log itself cannot be deleted here.">Clear filter</button></div>
  </form>
  <p class="warn" data-audit-note role="status" hidden></p>
  <div class="list audit-list">
    <table class="grid audit-grid" role="table" aria-label="Audit events"><thead role="rowgroup"><tr role="row"><th role="columnheader">ID</th><th role="columnheader">Time</th><th role="columnheader">Who</th><th role="columnheader">Action</th><th role="columnheader">Target</th><th role="columnheader">Outcome</th></tr></thead><tbody role="rowgroup" data-audit-rows><tr role="row"><td role="cell" class="muted" colspan="6">Loading…</td></tr></tbody></table>
  </div>
  <div class="actions audit-more"><button type="button" data-audit-older hidden>Older ▸</button></div>
</section>`

// The admin's Settings → Outgoing traffic (ui/egress.js, from GET /egress/settings and /egress/waiting)
export const EGRESS_VIEW_BODY = `
<section class="egress-page">
  <div class="list-head"><h1>Outgoing traffic</h1></div>
  <p class="muted">What every sandbox may reach outside, and what only an admin can allow. A sandbox's own rules are on the Outgoing tab of its panel.</p>
  <div data-egress-settings><p class="muted">Loading…</p></div>
</section>${EGRESS_DIALOG}${CONFIRM_DIALOG}`
