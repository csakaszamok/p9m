// A user's keys (Settings → Keys) and a sandbox's Keys tab, as HTML built by pure functions (no DOM): P9mKeys in the browser,
// module.exports in Node for the tests. ui/app.js renders it and handles the forms. No secret is ever in what the server answers.
;(function (root) {
  const P = typeof module !== 'undefined' && module.exports ? require('./panel.js') : root.P9mPanel
  const { esc } = P

  const UNAVAILABLE = {
    gateway: 'This sandbox has no egress gateway (the firewall is off for it, or on this server), and only through that it can use a key.',
    service: "The service that holds the keys (p9m-keys) does not answer. After an upgrade it needs this version's docker-compose.yml: tell your admin.",
    locked: 'The keys on the server do not open, so none is used and none can be given. Nothing in them was changed. Tell your admin: the log of p9m-keys says why. After an upgrade it needs this version’s docker-compose.yml.',
  }
  const SETUP = ['git config --global url."http://keys.p9m/github/".insteadOf https://github.com/',
    'git config --global --add url."http://keys.p9m/github/".insteadOf git@github.com:'].join('\n')

  const KINDS = [
    ['web', 'Web service', 'An API with an address and a token: GitLab, OpenAI, Stripe, your own'],
    ['github', 'GitHub', 'git clone, fetch and push, for the repositories you choose'],
    ['p9m', 'Another p9m server', 'A sandbox on another Purgatorium, through its API and MCP'],
    ['plain', 'Password or other secret', 'What is no web API: a database, a licence. The sandbox gets to see it'],
  ]
  const kindLabel = kind => KINDS.find(k => k[0] === kind)?.[1] ?? kind

  /** The repositories as typed: a line, a comma or a space between them; a GitHub address is taken for its repository */
  const reposOf = text => [...new Set(String(text ?? '').split(/[\s,]+/).filter(Boolean)
    .map(r => r.replace(/^(https?:\/\/(www\.)?github\.com\/|git@github\.com:)/i, '').replace(/\/+$/, '').replace(/\.git$/i, '')))]

  /** What the key is for, in one line */
  function forWhat(k) {
    if (k.kind === 'github') return k.repos.map(r => `<code>${esc(r.repo)}</code>${r.write ? ' (read and write)' : ''}`).join(', ')
    if (k.kind === 'p9m') return `<code>${esc(k.sandbox)}</code> at ${esc(k.address)}${k.certificate ? ', with a client certificate' : ''}`
    if (k.kind === 'web') return `${esc(k.address)}${k.auth.as === 'basic' ? `, as ${esc(k.auth.user)}` : k.auth.as === 'header' ? `, in ${esc(k.auth.header)}` : ''}`
    return 'The sandbox can read it'
  }
  /** Where a sandbox finds it */
  function inSandbox(k) {
    const at = 'http://keys.p9m'
    if (k.kind === 'github') return 'GitHub’s own addresses, after the lines below'
    if (k.kind === 'p9m') return `<code>${at}/p9m/${esc(k.name)}</code>, MCP <code>${at}/p9m/${esc(k.name)}/mcp</code>`
    return `<code>${at}/${k.kind === 'web' ? 'web' : 'secret'}/${esc(k.name)}</code>${k.kind === 'web' ? ` in place of <code>${esc(k.address)}</code>` : ''}`
  }

  /** The rows of Settings → Keys. when: a time as text; short: a sandbox's name as it is shown */
  function rows(keys, { when = iso => iso, short = n => n } = {}) {
    return keys.map(k => `<tr data-key="${esc(k.id)}">
      <td><b>${esc(k.name)}</b></td>
      <td>${esc(kindLabel(k.kind))}<br><small class="muted">${forWhat(k)}</small></td>
      <td data-label="Sandboxes">${k.sandboxes.length ? k.sandboxes.map(n => esc(short(n))).join(', ') : '<span class="muted">none</span>'}</td>
      <td data-label="Last used">${k.last_used ? esc(when(k.last_used)) : '<span class="muted">not yet</span>'}</td>
      <td class="row-actions"><button type="button" class="link" data-key-change="${esc(k.id)}" aria-label="Change ${esc(k.name)}">Change</button> <button type="button" class="link" data-key-delete="${esc(k.id)}" aria-label="Delete ${esc(k.name)}">Delete</button></td></tr>`).join('')
      || '<tr><td class="muted" colspan="5">No key yet.</td></tr>'
  }

  const field = (id, label, input, more = '') => `<label for="key-${id}">${label}</label>${input}${more ? `<p class="muted">${more}</p>` : ''}`
  const text = (id, name, value, more = '') => `<input id="key-${id}" name="${name}" value="${esc(value ?? '')}" spellcheck="false" autocapitalize="off" autocomplete="off" ${more}>`
  const secret = (id, name, value, keeps, more = '') => `<input id="key-${id}" name="${name}" type="password" value="${esc(value ?? '')}" autocomplete="new-password" spellcheck="false" ${keeps ? 'placeholder="(unchanged)"' : `required ${more}`}>`

  function githubFields(d, held) {
    const list = write => (held?.repos ?? []).filter(r => r.write === write).map(r => r.repo).join('\n')
    return field('read', 'Read only: repositories, one a line', `<textarea id="key-read" name="read" rows="3" spellcheck="false" placeholder="owner/repository">${esc(d.read ?? list(false))}</textarea>`)
      + field('write', 'Read and write: repositories, one a line', `<textarea id="key-write" name="write" rows="2" spellcheck="false" placeholder="owner/repository">${esc(d.write ?? list(true))}</textarea>`,
        '<b>What may be written to, any program in the sandbox can write to:</b> change or delete any branch, overwrite its history (a force push), and push code that the repository’s GitHub Actions then run. Purgatorium does not look into a push. Protect the main branch at GitHub first (<a href="https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches" target="_blank" rel="noopener noreferrer">branch protection</a>).')
      + field('token', 'Fine-grained token', secret('token', 'token', d.token, held, 'placeholder="github_pat_…"'),
        'Make it at GitHub → Settings → Developer settings → <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Fine-grained tokens</a>: these repositories only, and a date it ends. Permission: <b>Contents: Read-only</b>, or <b>Contents: Read and write</b> if any is under Read and write. Do not give it <b>Workflows</b>: without it GitHub refuses a push that changes a workflow file. A classic one (<code>ghp_…</code>) is not taken: it opens everything you can reach.')
  }
  function webFields(d, held) {
    const as = d.as ?? held?.auth.as ?? 'bearer'
    const option = (v, label) => `<option value="${v}"${v === as ? ' selected' : ''}>${label}</option>`
    return field('address', 'Address of the API', text('address', 'address', d.address ?? held?.address, 'required placeholder="https://api.example.com/v1"'), 'Only what is under this address is asked with the token. It needs a public address and a certificate that browsers trust.')
      + field('as', 'How it takes the token', `<select id="key-as" name="as" data-key-as>${option('bearer', 'Authorization: Bearer (most APIs)')}${option('header', 'A header of its own (X-Api-Key and the like)')}${option('basic', 'User name and password (Basic)')}</select>`)
      + (as === 'header' ? field('header', 'Name of the header', text('header', 'header', d.header ?? held?.auth.header, 'required placeholder="X-Api-Key"')) : '')
      + (as === 'basic' ? field('user', 'User name', text('user', 'user', d.user ?? held?.auth.user, 'required')) : '')
      + field('token', as === 'basic' ? 'Password' : as === 'header' ? 'Token: the whole value of the header' : 'Token', secret('token', 'token', d.token, held),
        '<b>What the token may do there, any program in the sandbox can do</b> as long as it is ticked: make one with few rights and a date it ends. A Claude login is not taken (Anthropic’s rules); an API key is.')
  }
  function p9mFields(d, held) {
    return field('address', 'Address of the server', text('address', 'address', d.address ?? held?.address, 'required placeholder="https://p9m.example.com"'))
      + field('token', 'Access token of that server, limited to one sandbox', secret('token', 'token', d.token, held, 'placeholder="p9m_…"'),
        '<b>What it opens, any program in the ticked sandboxes can use:</b> read, change and delete the files of that one sandbox, with the passwords in them, start and stop it, and open its apps. That is as good as being in it. Make the token there under <b>Access tokens</b>, for that sandbox only and with a date it ends. Any other is refused.')
      + `<details${d.certificate ? ' open' : ''}><summary>That server asks for a client certificate</summary>${field('certificate', 'The .pem file of a program, for that sandbox: its whole text', `<textarea id="key-certificate" name="certificate" rows="3" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----">${esc(d.certificate ?? '')}</textarea>`, held?.certificate ? 'One is here. Giving the token again, give it again too.' : '')}</details>`
  }
  const plainFields = (d, held) => '<p class="warn">This one goes into the sandbox: whatever runs there can read it and send it on. For anything with a web address choose <b>Web service</b>, and the sandbox never sees the token.</p>'
    + field('value', 'The secret', `<textarea id="key-value" name="value" rows="3" spellcheck="false" autocomplete="off" ${held ? 'placeholder="(unchanged)"' : 'required'}>${esc(d.value ?? '')}</textarea>`)
  const FIELDS = { github: githubFields, web: webFields, p9m: p9mFields, plain: plainFields }

  /** The form for a new key (key null) or one that is there. draft: what is typed, by the fields' names, and `sandboxes`, those ticked */
  function form({ key = null, draft = {}, sandboxes = [], error = null, short = n => n }) {
    const kind = key?.kind ?? draft.kind ?? 'web', ticked = new Set(draft.sandboxes ?? key?.sandboxes ?? [])
    return `<h2>${key ? `Change ${esc(key.name)}` : 'New key'}</h2>
      ${key ? '' : `<fieldset class="key-kinds"><legend>What is it for?</legend>${KINDS.map(([id, label, what]) => `<label class="check"><input type="radio" name="kind" value="${id}" data-key-kind${id === kind ? ' checked' : ''}> <span>${label}<br><small class="muted">${what}</small></span></label>`).join('')}</fieldset>`}
      <div class="keys-form">
      ${field('name', 'Name', text('name', 'name', draft.name ?? key?.name, 'required maxlength="32" pattern="[a-z0-9]([a-z0-9\\-]{0,30}[a-z0-9])?" title="a-z, 0-9 and -" placeholder="shop-api"'), 'a-z, 0-9 and -: it is part of the address in the sandbox.')}
      ${FIELDS[kind](draft, key)}
      </div>
      <fieldset class="key-sandboxes"><legend>Which sandboxes may use it?</legend>${sandboxes.map(n => `<label class="check"><input type="checkbox" name="sandbox" value="${esc(n)}"${ticked.has(n) ? ' checked' : ''}> ${esc(short(n))}</label>`).join('') || '<p class="muted">You have no sandbox yet.</p>'}</fieldset>
      ${error ? `<p class="error" role="alert">⚠ ${esc(error)}</p>` : ''}
      <div class="actions"><button type="button" data-key-cancel>Cancel</button><button class="primary">Save</button></div>`
  }

  /** The form's fields as POST /keys and PUT /keys/:id take them. Throws, with words, where the secret has to be given again */
  function bodyOf(f, key = null) {
    const t = n => String(f[n] ?? '').trim(), kind = key?.kind ?? f.kind
    const all = { name: t('name'), sandboxes: f.sandboxes ?? [] }
    if (kind === 'github') return { ...all, kind, repos: [...reposOf(f.read).map(repo => ({ repo, write: false })), ...reposOf(f.write).map(repo => ({ repo, write: true }))], ...(t('token') ? { token: t('token') } : {}) }
    if (kind === 'plain') return f.value || !key ? { ...all, kind, value: f.value ?? '' } : all
    const auth = f.as === 'basic' ? { as: 'basic', user: t('user') } : f.as === 'header' ? { as: 'header', header: t('header') } : { as: 'bearer' }
    // A password is as it was typed: a space at its end may be a part of it
    const token = kind === 'web' && auth.as === 'basic' ? String(f.token ?? '') : t('token'), certificate = t('certificate')
    if (key && !token) {
      const same = t('address').replace(/\/+$/, '') === key.address && !certificate && (kind !== 'web' || JSON.stringify(auth) === JSON.stringify(key.auth))
      if (!same) throw new Error('Give the token again too: the one that is here is not sent to an address, or in a way, that it was not given for')
      return all
    }
    return { ...all, kind, address: t('address'), token, ...(kind === 'web' ? { auth } : certificate ? { certificate: certificate + '\n' } : {}) }
  }

  const newFor = name => `/settings/keys?new=${encodeURIComponent(name)}`

  /** A sandbox's tab. v: GET /sandboxes/:name/keys. ctx: name, error, note */
  function keysTab(v, ctx = {}) {
    const lines = (ctx.error ? `<p class="error" role="alert">⚠ ${esc(ctx.error)}</p>` : '') + (ctx.note ? `<p class="muted" role="status">${esc(ctx.note)}</p>` : '')
    const said = lines ? `<div class="egress-said">${lines}<button type="button" class="link" data-keys-dismiss aria-label="Dismiss the message">Dismiss</button></div>` : ''
    const intro = '<p class="muted">Programs in the sandbox use these without having them: Purgatorium puts the token on outside. What is ticked, everything in the sandbox can use.</p>'
    const warn = v.available === 'yes' ? '' : `<p class="warn">${esc(UNAVAILABLE[v.available] ?? UNAVAILABLE.service)}</p>`
    if (v.available === 'service' || v.available === 'locked') return `<div class="keys">${said}${intro}${warn}</div>`
    const list = v.keys.map(k => `<li><label class="check"><input type="checkbox" data-key-use="${esc(k.id)}"${k.use ? ' checked' : ''}${v.may.set || (k.use && v.may.remove) ? '' : ' disabled'}>
        <span><b>${esc(k.name)}</b> <small class="muted">${esc(kindLabel(k.kind))}: ${forWhat(k)}</small>${k.use ? `<br><small>In the sandbox: ${inSandbox(k)}</small>` : ''}</span></label></li>`).join('')
    const git = v.keys.some(k => k.use && k.kind === 'github') ? `<h3>For git in the sandbox, once</h3>
      <p class="muted">After this every GitHub address works as before, public repositories too. In a container of the sandbox as well, if git runs there.</p>
      <pre class="keys-setup">${esc(SETUP)}</pre><button class="link copy-btn" data-copy-text="${esc(SETUP)}" title="Copy">copy</button>` : ''
    return `<div class="keys">${said}${intro}${warn}
      ${list ? `<ul class="key-list">${list}</ul>` : `<p>${v.may.set ? 'You have no key yet.' : 'It may use no key.'}</p>`}
      ${v.may.set ? `<div class="actions"><a class="button-like" href="${esc(newFor(ctx.name ?? ''))}">New key</a> <a href="/settings/keys">All my keys</a></div>` : '<p class="muted">Only the sandbox’s owner gives it a key. You can take one away.</p>'}
      ${git}
      <p class="muted">The address of each has to be allowed on the <b>Outgoing</b> tab. <code>curl http://keys.p9m/</code> in the sandbox lists what is here.</p></div>`
  }

  const api = { keysTab, rows, form, bodyOf, reposOf, newFor, SETUP, UNAVAILABLE }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mKeys = api
})(typeof window !== 'undefined' ? window : globalThis)
