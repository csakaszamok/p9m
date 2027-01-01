// A sandbox's Keys tab: the tokens it may use without having them, as HTML built by pure functions (no DOM): P9mKeys in
// the browser, module.exports in Node for the tests. ui/app.js renders it and handles the form. No token is ever in what
// the server answers.
;(function (root) {
  const P = typeof module !== 'undefined' && module.exports ? require('./panel.js') : root.P9mPanel
  const { esc } = P

  const UNAVAILABLE = {
    gateway: 'This sandbox has no egress gateway (the firewall is off for it, or on this server), and only through that it can use a token kept here.',
    service: "The service that holds the tokens (p9m-keys) does not answer. After an upgrade it needs this version's docker-compose.yml: tell your admin.",
  }
  const SETUP = ['git config --global url."http://keys.p9m/github/".insteadOf https://github.com/',
    'git config --global --add url."http://keys.p9m/github/".insteadOf git@github.com:'].join('\n')

  /** The repositories as typed: a line, a comma or a space between them; a GitHub address is taken for its repository */
  const reposOf = text => [...new Set(String(text ?? '').split(/[\s,]+/).filter(Boolean)
    .map(r => r.replace(/^(https?:\/\/(www\.)?github\.com\/|git@github\.com:)/i, '').replace(/\/+$/, '').replace(/\.git$/i, '')))]
  /** The form's fields as PUT /sandboxes/:name/keys/github takes them */
  const githubBody = f => ({ repos: reposOf(f.repos), ...(String(f.token ?? '').trim() ? { token: String(f.token).trim() } : {}) })

  /** v: GET /sandboxes/:name/keys. ctx: draft ({ token, repos }, typed and not saved), error, note, when (a time as text) */
  function keysTab(v, ctx = {}) {
    const when = ctx.when ?? (iso => iso)
    const lines = (ctx.error ? `<p class="error" role="alert">⚠ ${esc(ctx.error)}</p>` : '') + (ctx.note ? `<p class="muted" role="status">${esc(ctx.note)}</p>` : '')
    const said = lines ? `<div class="egress-said">${lines}<button type="button" class="link" data-keys-dismiss aria-label="Dismiss the message">Dismiss</button></div>` : ''
    const intro = `<h3>GitHub</h3>
      <p class="muted">Git in the sandbox clones and fetches private repositories with a token that is not in it: Purgatorium puts it on outside. A program in the sandbox can use it as long as it is here, for reading these repositories, and cannot see it. Pushing does not work this way yet.</p>`
    if (v.available !== 'yes') return `<div class="keys">${said}${intro}<p class="warn">${esc(UNAVAILABLE[v.available] ?? UNAVAILABLE.service)}</p></div>`
    const g = v.github
    const state = g ? `<p data-keys-state>A token is here since ${esc(when(g.since))}, ${g.last_used ? `last used ${esc(when(g.last_used))}` : 'not used yet'}, for: ${g.repos.map(r => `<code>${esc(r)}</code>`).join(', ')}.</p>`
      : '<p data-keys-state>No token is here.</p>'
    const draft = ctx.draft ?? {}
    const form = v.may.set ? `<form class="keys-form" data-keys-form autocomplete="off">
        <label for="keys-repos">Repositories, one a line</label>
        <textarea id="keys-repos" name="repos" rows="3" spellcheck="false" placeholder="owner/repository" required>${esc(draft.repos ?? (g ? g.repos.join('\n') : ''))}</textarea>
        <label for="keys-token">Fine-grained token${g ? ' (empty: the one that is here stays)' : ''}</label>
        <input id="keys-token" name="token" type="password" autocomplete="new-password" spellcheck="false" placeholder="github_pat_…" value="${esc(draft.token ?? '')}"${g ? '' : ' required'}>
        <p class="muted">Make it at GitHub → Settings → Developer settings → <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Fine-grained tokens</a>: these repositories only, <b>Contents: Read-only</b>, and a date it ends. A classic one (<code>ghp_…</code>) is not taken: it opens everything you can reach.</p>
        <div class="actions"><button class="primary">Save</button>${g ? '<button type="button" data-keys-remove>Remove</button>' : ''}</div>
      </form>` : `<p class="muted">Only the sandbox's owner gives it a token.</p>${g && v.may.remove ? '<div class="actions"><button type="button" data-keys-remove>Remove</button></div>' : ''}`
    return `<div class="keys">${said}${intro}${state}${form}
      <h3>In the sandbox, once</h3>
      <p class="muted">After this every GitHub address works as before, public repositories too. In a container of the sandbox as well, if git runs there. <code>github.com</code> has to be allowed on the <b>Outgoing</b> tab.</p>
      <pre class="keys-setup">${esc(SETUP)}</pre><button class="link copy-btn" data-copy-text="${esc(SETUP)}" title="Copy">copy</button>
      <p class="muted">The token is kept in memory only: after a restart or an upgrade of Purgatorium give it again. Root on the server could read it there.</p></div>`
  }

  const api = { keysTab, githubBody, reposOf, SETUP, UNAVAILABLE }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mKeys = api
})(typeof window !== 'undefined' ? window : globalThis)
