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
  const githubBody = f => ({ repos: [...reposOf(f.read).map(repo => ({ repo, write: false })), ...reposOf(f.write).map(repo => ({ repo, write: true }))], ...(String(f.token ?? '').trim() ? { token: String(f.token).trim() } : {}) })

  /** The other form's, as PUT /sandboxes/:name/keys/p9m/:entry takes them */
  const serverBody = f => ({ address: String(f.address ?? '').trim(), token: String(f.token ?? '').trim(), ...(String(f.certificate ?? '').trim() ? { certificate: String(f.certificate).trim() + '\n' } : {}) })

  /** The other p9m servers: each entry with its addresses in the sandbox, and the form for one more */
  function serversPart(v, draft, when) {
    const rows = (v.p9m ?? []).map(s => {
      const at = `http://keys.p9m/p9m/${s.entry}`
      return `<li data-keys-server="${esc(s.entry)}"><b>${esc(s.entry)}</b>: the sandbox <code>${esc(s.sandbox)}</code> at ${esc(s.address)}${s.certificate ? ', with a client certificate' : ''}. Here since ${esc(when(s.since))}, ${s.last_used ? `last used ${esc(when(s.last_used))}` : 'not used yet'}.
        <br>API <code>${esc(at)}</code>, MCP <code>${esc(at)}/mcp</code>${v.may.remove ? ` <button type="button" class="link" data-keys-server-remove="${esc(s.entry)}" aria-label="Remove ${esc(s.entry)}">Remove</button>` : ''}</li>`
    }).join('')
    const form = v.may.set ? `<form class="keys-form" data-keys-server-form autocomplete="off">
        <label for="keys-entry">Name, for use in this sandbox</label>
        <input id="keys-entry" name="entry" required maxlength="32" pattern="[a-z0-9]([a-z0-9\\-]{0,30}[a-z0-9])?" title="a-z, 0-9 and -" spellcheck="false" placeholder="office" value="${esc(draft.entry ?? '')}">
        <label for="keys-address">Address of the server</label>
        <input id="keys-address" name="address" required spellcheck="false" placeholder="https://p9m.example.com" value="${esc(draft.address ?? '')}">
        <label for="keys-server-token">Access token of that server, limited to one sandbox</label>
        <input id="keys-server-token" name="token" type="password" required autocomplete="new-password" spellcheck="false" placeholder="p9m_…" value="${esc(draft.token ?? '')}">
        <p class="muted"><b>What it opens, any program in this sandbox can use:</b> read, change and delete the files of that one sandbox, with the passwords in them, start and stop it, and open its apps. That is as good as being in it. Make the token on that server under <b>Access tokens</b>, for that sandbox only and with a date it ends. Any other token is refused: it would open everything you have there.</p>
        <details${draft.certificate ? ' open' : ''}><summary>That server asks for a client certificate</summary>
          <label for="keys-certificate">The .pem file of a program, for that sandbox: its whole text</label>
          <textarea id="keys-certificate" name="certificate" rows="3" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----">${esc(draft.certificate ?? '')}</textarea></details>
        <p class="muted">A name that is here already is replaced. Only a server with a public address and a certificate that browsers trust can be used, and the <b>Outgoing</b> tab has to allow it.</p>
        <div class="actions"><button class="primary">Save</button></div>
      </form>` : ''
    return `<h3>Other p9m servers</h3>
      <p class="muted">A program or an agent in this sandbox works with a sandbox on another Purgatorium, through its API and MCP, with a token that is not in it.</p>
      ${rows ? `<ul data-keys-servers>${rows}</ul>` : '<p data-keys-servers>None.</p>'}${form}`
  }

  /** v: GET /sandboxes/:name/keys. ctx: draft ({ token, read, write, p9m: the other form's }, typed and not saved), error, note, when (a time as text) */
  function keysTab(v, ctx = {}) {
    const when = ctx.when ?? (iso => iso)
    const lines = (ctx.error ? `<p class="error" role="alert">⚠ ${esc(ctx.error)}</p>` : '') + (ctx.note ? `<p class="muted" role="status">${esc(ctx.note)}</p>` : '')
    const said = lines ? `<div class="egress-said">${lines}<button type="button" class="link" data-keys-dismiss aria-label="Dismiss the message">Dismiss</button></div>` : ''
    const intro = `<h3>GitHub</h3>
      <p class="muted">Git in the sandbox reads private repositories, and pushes to those you choose, with a token that is not in it: Purgatorium puts it on outside. A program in the sandbox can use it as long as it is here, for these repositories, and cannot see it.</p>`
    if (v.available !== 'yes') return `<div class="keys">${said}${intro}<p class="warn">${esc(UNAVAILABLE[v.available] ?? UNAVAILABLE.service)}</p></div>`
    const g = v.github
    const state = g ? `<p data-keys-state>A token is here since ${esc(when(g.since))}, ${g.last_used ? `last used ${esc(when(g.last_used))}` : 'not used yet'}, for: ${g.repos.map(r => `<code>${esc(r.repo)}</code> (${r.write ? 'read and write' : 'read'})`).join(', ')}.</p>`
      : '<p data-keys-state>No token is here.</p>'
    const draft = ctx.draft ?? {}
    const held = write => g ? g.repos.filter(r => r.write === write).map(r => r.repo).join('\n') : ''
    const form = v.may.set ? `<form class="keys-form" data-keys-form autocomplete="off">
        <label for="keys-read">Read only: repositories, one a line</label>
        <textarea id="keys-read" name="read" rows="3" spellcheck="false" placeholder="owner/repository">${esc(draft.read ?? held(false))}</textarea>
        <label for="keys-write">Read and write: repositories, one a line</label>
        <textarea id="keys-write" name="write" rows="2" spellcheck="false" placeholder="owner/repository">${esc(draft.write ?? held(true))}</textarea>
        <p class="muted"><b>What may be written to, any program in the sandbox can write to:</b> change or delete any branch, overwrite its history (a force push), and push code that the repository's GitHub Actions then run. Purgatorium does not look into a push. Protect the main branch at GitHub first (<a href="https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches" target="_blank" rel="noopener noreferrer">branch protection</a>).</p>
        <label for="keys-token">Fine-grained token${g ? ' (empty: the one that is here stays)' : ''}</label>
        <input id="keys-token" name="token" type="password" autocomplete="new-password" spellcheck="false" placeholder="github_pat_…" value="${esc(draft.token ?? '')}"${g ? '' : ' required'}>
        <p class="muted">Make it at GitHub → Settings → Developer settings → <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Fine-grained tokens</a>: these repositories only, and a date it ends. Permission: <b>Contents: Read-only</b>, or <b>Contents: Read and write</b> if any is under Read and write (Purgatorium keeps the others to reading). Do not give it <b>Workflows</b>: without it GitHub refuses a push that changes a workflow file. A classic one (<code>ghp_…</code>) is not taken: it opens everything you can reach.</p>
        <div class="actions"><button class="primary">Save</button>${g ? '<button type="button" data-keys-remove>Remove</button>' : ''}</div>
      </form>` : `<p class="muted">Only the sandbox's owner gives it a token.</p>${g && v.may.remove ? '<div class="actions"><button type="button" data-keys-remove>Remove</button></div>' : ''}`
    return `<div class="keys">${said}${intro}${state}${form}
      <h3>In the sandbox, once</h3>
      <p class="muted">After this every GitHub address works as before, public repositories too. In a container of the sandbox as well, if git runs there. <code>github.com</code> has to be allowed on the <b>Outgoing</b> tab.</p>
      <pre class="keys-setup">${esc(SETUP)}</pre><button class="link copy-btn" data-copy-text="${esc(SETUP)}" title="Copy">copy</button>
      ${serversPart(v, draft.p9m ?? {}, when)}
      <p class="muted">Tokens are kept in memory only: after a restart or an upgrade of Purgatorium give them again. Root on the server could read them there.</p></div>`
  }

  const api = { keysTab, githubBody, serverBody, reposOf, SETUP, UNAVAILABLE }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mKeys = api
})(typeof window !== 'undefined' ? window : globalThis)
