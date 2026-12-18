// A sandbox's outgoing traffic (its panel's Outgoing tab), the admin's Settings → Outgoing traffic, the list's mark and
// the notice, as HTML built by pure functions (no DOM): P9mEgress in the browser, module.exports in Node for the tests.
// ui/app.js renders it and handles the clicks. Everything here but the sandbox's name comes from the sandbox or its
// agent (hosts, reasons, counts): every value goes through esc, in text and in attributes alike.
;(function (root) {
  const P = typeof module !== 'undefined' && module.exports ? require('./panel.js') : root.P9mPanel
  const { esc } = P

  /** What is and is not in force when the sandbox is not filtered: one sentence each */
  const FILTERED = {
    'no-gateway': 'An admin took this sandbox off the gateway: its outgoing traffic is not filtered at all, everything gets out, and nothing here is in force.',
    off: 'Outgoing traffic is not filtered on this server: everything gets out, and nothing here is in force.',
    'not-yet': 'This sandbox was made before outgoing traffic was filtered, and has not been moved over yet: everything gets out for now.',
    runtime: "This sandbox's runtime has no gateway: its outgoing traffic is not filtered, and everything gets out.",
  }
  const MODE_TEXT = {
    block: 'Block: only what is allowed gets out (the list below and the base list); the rest is refused and waits here.',
    monitor: 'Monitor: everything gets out but private addresses, and is listed here.',
  }
  const ASK_TEXT = 'Only an admin can allow this address (a private one, or one on the never list). Ask your admin: they see it in their list of what waits for an admin.'
  const REASON = 200
  const NOTICE_NAMES = 3
  // A full sandbox name as the server makes them: anything else gets no button and no link
  const SANDBOX = /^[a-z0-9][a-z0-9_-]{0,127}$/
  // services/egress/addresses.ts PRIVATE_RANGES: the browser leaves out what it can tell an owner cannot allow
  const PRIVATE_RANGES = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
    '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']

  const target = t => t.port === undefined || t.port === null ? String(t.host) : `${t.host}:${t.port}`
  const keyOf = t => `${t.host}|${t.port ?? ''}`
  /** An IPv4 address (a range: its first) as a number, or null */
  function ipv4(host) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/\d{1,2})?$/.exec(String(host))
    if (!m || m.slice(1, 5).some(o => Number(o) > 255)) return null
    return m.slice(1, 5).reduce((a, o) => a * 256 + Number(o), 0)
  }
  /** An IPv4 address or range the browser can tell is private (the server judges the rest: the host's own, names) */
  function isPrivate(host) {
    const ip = ipv4(host)
    if (ip === null) return false
    return PRIVATE_RANGES.some(r => {
      const [net, bits] = r.split('/'), block = 2 ** (32 - Number(bits))
      return Math.floor(ip / block) === Math.floor(ipv4(net) / block)
    })
  }
  function ago(iso, now) {
    const min = Math.max(0, Math.floor(((now ?? Date.now()) - Date.parse(iso)) / 60000))
    if (!Number.isFinite(min) || min < 1) return 'just now'
    if (min < 60) return `${min} min ago`
    if (min < 1440) return `${Math.floor(min / 60)} h ago`
    return `${Math.floor(min / 1440)} d ago`
  }
  // Decimal, as Docker prints sizes
  const size = b => b >= 1e9 ? `${Number((b / 1e9).toFixed(1))} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  const cut = s => { const t = String(s ?? ''); return t.length > REASON ? `${t.slice(0, REASON)}…` : t }
  const attrs = t => `data-host="${esc(t.host)}"${t.port === undefined || t.port === null ? '' : ` data-port="${esc(t.port)}"`}`
  /** sandbox: on the admin's page, the line's (a name SANDBOX matched); in a panel, the one shown */
  const button = (act, t, label, cls = 'link', sandbox = null) => `<button type="button" class="${cls}"${sandbox ? ` data-sandbox="${esc(sandbox)}"` : ''} data-egress-act="${act}"${t ? ` ${attrs(t)}` : ''}>${label}</button>`

  /** A waiting line's address, count, when, and the reason it was asked for with, as text */
  function lineText(w, now) {
    const where = w.folded !== undefined ? ` <span class="muted">${plural(Number(w.folded), 'name')} under it</span>` : ''
    const asked = w.asked ? `<div class="egress-reason muted">${w.asked.by === 'api' ? 'asked over the API' : 'asked from inside the sandbox'}: “${esc(cut(w.asked.reason))}”</div>` : ''
    return `<td class="egress-host"><code>${esc(target(w))}</code>${where}${asked}</td><td class="num">${esc(Number(w.count))}×</td><td class="muted">${esc(ago(w.last, now))}</td>`
  }
  /** What can be done with a waiting line. may.admin: the caller may open what only an admin can. */
  function lineActions(w, may, sandbox = null) {
    if (!may.change) return ''
    const refuse = button('refuse', w, 'Refuse', 'link', sandbox)
    if (w.needs === 'admin' && !may.admin) return `<span class="egress-needs">needs an admin</span> ${button('ask', w, 'Ask')} ${refuse}`
    // A folded line is many names: each is allowed on its own (+ Add), or the pattern
    if (w.folded !== undefined) return refuse
    return `${button('allow', w, 'Allow', 'link', sandbox)} ${button('hour', w, '1 hour', 'link', sandbox)} ${refuse}`
  }

  function waitingSection(v, ctx) {
    const rows = v.waiting.map(w => `<tr data-egress-line>${lineText(w, ctx.now)}<td class="egress-acts">${lineActions(w, v.may)}</td></tr>`)
    return `<h3>Waiting (${v.waiting.length})</h3>${rows.length
      ? `<table class="panel-table egress-table"><tbody>${rows.join('')}</tbody></table>`
      : '<p class="muted">Nothing waits: nothing was refused lately.</p>'}`
  }

  function entriesSection(v, ctx) {
    const left = until => {
      const min = Math.max(1, Math.ceil((Date.parse(until) - (ctx.now ?? Date.now())) / 60000))
      return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min left` : `${plural(min, 'minute')} left`
    }
    const rows = v.entries.map(e => `<tr><td class="egress-host"><code>${esc(target(e))}</code>${e.port === undefined ? ' <span class="muted">ports 80 and 443</span>' : ''}</td>
      <td class="muted">${e.until ? esc(left(e.until)) : 'until removed'}${e.by_admin ? ' · by an admin' : ''}</td>
      <td class="egress-acts">${v.may.change && (!e.by_admin || v.may.admin) ? button('remove', e, 'Remove', 'link danger-link') : ''}</td></tr>`)
    const base = v.base_list
    const baseRow = `<tr><td><details class="egress-base"><summary>Base list (${base.entries.length})</summary><p class="muted">Allowed for every sandbox in block mode, set by the admin.</p><ul>${base.entries.map(b => `<li><code>${esc(b)}</code></li>`).join('')}</ul></details></td>
      <td>${base.on ? '<span class="ok">✓ on</span>' : '<span class="muted">off</span>'}</td>
      <td class="egress-acts">${v.may.change ? `<button type="button" class="link" data-egress-act="base" data-on="${base.on ? 'false' : 'true'}">${base.on ? 'Turn off' : 'Turn on'}</button>` : ''}</td></tr>`
    const add = v.may.change ? ` ${button('add', null, '+ Add')}` : ''
    return `<div class="egress-subhead"><h3>Allowed here</h3>${add}</div>${v.entries.length ? '' : '<p class="muted">Nothing allowed here yet.</p>'}<table class="panel-table egress-table"><tbody>${rows.join('')}${baseRow}</tbody></table>`
  }

  function destinationsSection(v) {
    const rows = v.destinations.map(d => `<tr><td class="egress-host"><code>${esc(target(d))}</code></td><td class="num">${esc(plural(Number(d.connections), 'connection'))}</td><td class="num">${esc(size(Number(d.sent) + Number(d.received)))}</td></tr>`)
    const make = v.mode === 'monitor' && v.may.change && v.destinations.length
      ? `<div class="actions">${button('make-list', null, 'Make these the allow list', '')}</div><p class="muted">Allows each of these on its port and switches to block mode: from then on only they get out.</p>` : ''
    return `<h3>Where it talked to, 30 days</h3>${rows.length ? `<table class="panel-table egress-table"><tbody>${rows.join('')}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}${make}`
  }

  function modeSection(v) {
    const on = m => v.mode === m
    const switcher = v.may.change
      ? `<span class="mode-switch egress-mode" role="group" aria-label="Mode">${['block', 'monitor'].map(m => `<button type="button" aria-pressed="${on(m)}" data-egress-act="mode" data-mode="${m}"${m === 'monitor' && !v.may.monitor && !on(m) ? ' disabled' : ''}>${m === 'block' ? 'Block' : 'Monitor'}</button>`).join('')}</span>`
      : `<span class="muted">Mode: ${v.mode === 'block' ? 'Block' : 'Monitor'}</span>`
    const no = v.may.change && !v.may.monitor && v.mode === 'block' ? '<p class="muted">Only an admin can switch it to monitor mode.</p>' : ''
    const open = v.mode !== 'monitor' ? ''
      : v.may.admin ? `<p class="muted"><label class="check"><input type="checkbox" data-egress-act="private"${v.private_open ? ' checked' : ''}> Private addresses open too (only an admin sets this; block mode ends it)</label></p>`
      : v.private_open ? '<p><span class="warn">⚠ Private addresses are open too (set by an admin)</span></p>' : ''
    return `<div class="egress-subhead">${switcher}</div><p class="muted">${MODE_TEXT[v.mode] ?? ''}</p>${no}${open}`
  }

  /**
   * The Outgoing tab. v: GET /sandboxes/:name/egress (EgressView); ctx: { now, error (the last action's, e.g. the
   * damaged settings' 503), warning (a saved change the gateway was not told of) }.
   */
  function egressTab(v, ctx = {}) {
    const said = (ctx.error ? `<p class="error" data-egress-error role="alert">⚠ ${esc(ctx.error)}</p>` : '')
      + (ctx.warning ? `<p class="warn" role="status">⚠ ${esc(ctx.warning)}</p>` : '')
      + (ctx.note ? `<p class="muted" role="status">${esc(ctx.note)}</p>` : '')
    if (v.filtered !== 'yes') {
      const kept = v.entries.length ? `<h3>Saved, not in force now</h3><ul class="egress-kept">${v.entries.map(e => `<li><code>${esc(target(e))}</code></li>`).join('')}</ul>` : ''
      return `<div class="egress">${said}<p class="egress-off">${esc(FILTERED[v.filtered] ?? FILTERED.off)}</p>${kept}</div>`
    }
    return `<div class="egress">${said}${modeSection(v)}${waitingSection(v, ctx)}${entriesSection(v, ctx)}${destinationsSection(v)}</div>`
  }

  /** What Make these the allow list allows: each destination on its port; an owner's without the private ones. */
  function listEntries(v) {
    const seen = new Set()
    return v.destinations.filter(d => (v.may.admin || !isPrivate(d.host)) && !seen.has(keyOf(d)) && seen.add(keyOf(d)))
      .map(d => ({ host: d.host, port: d.port }))
  }

  const radio = (value, label, on) => `<label class="check"><input type="radio" name="for" value="${value}"${on ? ' checked' : ''}> ${label}</label>`
  /** The Allow dialog's fields. t: the waiting line ({host, port?}), or null for + Add (the host to type). */
  function allowDialog(t, { hour = false } = {}) {
    const what = t
      ? `<p><code>${esc(target(t))}</code></p><input type="hidden" name="host" value="${esc(t.host)}">${t.port === undefined || t.port === null ? '' : `<input type="hidden" name="port" value="${esc(t.port)}">`}`
      : '<label>Name, address or range<input name="host" required maxlength="300" placeholder="api.example.com, *.example.com, 203.0.113.0/24" autocomplete="off" spellcheck="false"></label>'
    const port = t && t.port !== undefined && t.port !== null ? '<p class="muted">That port only.</p>'
      : '<label>Port <small class="muted">empty: 80 and 443</small><input name="port" type="number" min="1" max="65535" value="" placeholder="80 and 443" inputmode="numeric"></label>'
    return `<h2>${t ? 'Allow' : 'Allow an address'}</h2>${what}${port}<div class="egress-for">${radio('', 'Until removed', !hour)}${radio('1h', 'For 1 hour', hour)}</div>`
  }
  /** The dialog's fields as POST /sandboxes/:name/egress/entries takes them, or what is wrong. */
  function allowBody(f) {
    const host = String(f.host ?? '').trim()
    if (!host) return { error: 'Give a name, an address or a range' }
    const p = String(f.port ?? '').trim()
    if (p && !(/^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535)) return { error: 'The port is a number from 1 to 65535, or empty for 80 and 443' }
    return { entries: [{ host, ...(p ? { port: Number(p) } : {}) }], ...(f.for === '1h' ? { for: '1h' } : {}) }
  }
  /** Make these the allow list: what will be allowed, before it is. */
  function listDialog(entries) {
    return `<h2>Make these the allow list</h2>
      <p>${entries.length ? `These ${plural(entries.length, 'address', 'addresses')} are allowed, each on its port, and the sandbox switches to block mode: anything else is refused from then on.` : 'Nothing to allow: the sandbox switches to block mode, and only the base list gets out.'}</p>
      ${entries.length ? `<ul class="egress-confirm">${entries.map(e => `<li><code>${esc(target(e))}</code></li>`).join('')}</ul>` : ''}`
  }

  /** The sandbox list's mark: how many addresses wait, in words beside the icon. */
  const ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 13 6.5h-3.2V11H6.2V6.5H3Z"/><path d="M3 13h10v1.5H3Z"/></svg>'
  function waitingMark(s) {
    const n = Number(s.egress?.waiting) || 0
    if (n <= 0) return ''
    const title = `${n === 1 ? '1 address waits' : `${n} addresses wait`} for a decision on the Outgoing tab`
    return ` <span class="egress-mark" title="${esc(title)}">${ICON}${esc(n)} waiting</span>`
  }

  // ---------- the notice: once per destination, at most one in a gap ----------
  /** Each sandbox's waiting count, from GET /sandboxes */
  const counts = list => new Map(list.map(s => [s.name, Number(s.egress?.waiting) || 0]))
  /** The sandboxes of `me` whose count went up since the last poll (none at the first: that is the baseline) */
  const grown = (before, list, me) => before ? list.filter(s => (s.owner || 'admin') === me && (Number(s.egress?.waiting) || 0) > (before.get(s.name) ?? 0)).map(s => s.name) : []
  function noticeKeeper(gap = 60_000) {
    const seen = new Set(), pending = new Map()
    let last = -Infinity
    const mark = (name, lines) => lines.filter(w => { const k = `${name}|${keyOf(w)}`; return !seen.has(k) && seen.add(k) })
    return {
      /** Lines of a sandbox: those not noticed before wait for the next notice */
      offer(name, short, lines) {
        const fresh = mark(name, lines)
        if (!fresh.length) return
        const p = pending.get(name) ?? { name, short, hosts: [] }
        p.hosts.push(...fresh.map(target))
        pending.set(name, p)
      },
      /** Lines seen on the tab itself: no notice for them */
      see(name, lines) { mark(name, lines) },
      /** The notice due now, or null */
      take(now) {
        if (!pending.size || now - last < gap) return null
        last = now
        const items = [...pending.values()]
        pending.clear()
        return items
      },
    }
  }
  /** The notice's text: the sandbox and the hosts (escaped), never a reason; a button to its tab for a real name. */
  function noticeHtml(items) {
    const lines = items.map(i => {
      const named = i.hosts.slice(0, NOTICE_NAMES).map(h => `<code>${esc(h)}</code>`).join(', ')
      const more = i.hosts.length > NOTICE_NAMES ? ` and ${i.hosts.length - NOTICE_NAMES} more` : ''
      const open = SANDBOX.test(i.name) ? ` <button type="button" class="link" data-egress-open="${esc(i.name)}">Open its Outgoing tab</button>` : ''
      return `<p><strong>${esc(i.short)}</strong>: ${named}${more} ${i.hosts.length === 1 ? 'was' : 'were'} refused and ${i.hosts.length === 1 ? 'waits' : 'wait'} for you.${open}</p>`
    })
    return `${lines.join('')}<button type="button" class="link egress-notice-close" data-egress-notice-close aria-label="Close the notice">✕</button>`
  }

  // ---------- the admin's page: Settings → Outgoing traffic ----------
  const lines = list => list.map(esc).join('\n')
  /** What only an admin can open, from every sandbox: w is GET /egress/waiting ({waiting, more}); ctx: { shortName, now } */
  function adminWaiting(w, ctx = {}) {
    const short = n => esc(ctx.shortName ? ctx.shortName(n) : n)
    const may = { change: true, admin: true }
    const rows = w.waiting.map(x => {
      const acts = SANDBOX.test(x.sandbox) ? lineActions(x, may, x.sandbox) : ''
      return `<tr data-egress-line><td>${short(x.sandbox)} <span class="muted">${esc((x.owner || 'admin') === 'admin' ? 'admin API' : x.owner)}</span></td>${lineText(x, ctx.now)}<td class="egress-acts">${acts}</td></tr>`
    })
    return `<h2>Waiting for an admin (${w.waiting.length})</h2>
      <p class="muted">Private addresses, the host's own, and what is on the never list: refused in every sandbox until an admin allows them there.</p>
      ${rows.length ? `<table class="grid egress-table"><thead><tr><th>Sandbox</th><th>Address</th><th>Times</th><th>Last</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table>` : '<p class="muted">Nothing waits for an admin.</p>'}
      ${w.more ? '<p class="muted">Only the newest 1000 are shown: allow or refuse some to see the rest.</p>' : ''}`
  }
  /**
   * settings: GET /egress/settings; w: GET /egress/waiting ({waiting, more}); ctx: { shortName, now }.
   * What only an admin can open, from every sandbox (ui/app.js redraws just that part), then the admin's limits as a form.
   */
  function settingsForm(settings, w, ctx = {}) {
    const waiting = `<section class="egress-box" data-egress-waiting>${adminWaiting(w, ctx)}</section>`
    const option = (v, label) => `<option value="${v}"${settings.new_mode === v ? ' selected' : ''}>${label}</option>`
    const form = `<form class="egress-box egress-settings-form" data-egress-settings-form>
      <h2>Limits</h2>
      <label>Mode for new sandboxes<select name="new_mode">${option('block', 'Block: only what is allowed gets out')}${option('monitor', 'Monitor: everything gets out but private addresses')}</select></label>
      <label class="check"><input type="checkbox" name="owners_may_monitor"${settings.owners_may_monitor ? ' checked' : ''}> Owners may switch their sandboxes to monitor mode <small class="muted">off: only an admin does; those in it stay</small></label>
      <label>Base list <small class="muted">allowed for every sandbox in block mode; one a line: a name, *.name, an address or range, a port after a colon (none: 80 and 443)</small><textarea name="base" rows="10" spellcheck="false" autocomplete="off">${lines(settings.base)}</textarea></label>
      <label>Never list <small class="muted">what no owner can allow, in monitor mode too; one a line, without a port</small><textarea name="never" rows="5" spellcheck="false" autocomplete="off">${lines(settings.never)}</textarea></label>
      <p class="muted">Always on it: ${settings.fixed_never.map(n => `<code>${esc(n)}</code>`).join(', ') || 'nothing'}</p>
      <p class="error" data-egress-settings-error role="alert" hidden></p><p class="muted" data-egress-settings-status role="status" hidden></p>
      <div class="actions"><button class="primary">Save</button></div></form>`
    const problem = settings.problem ? `<p class="error" role="alert">⚠ ${esc(settings.problem)}</p>` : ''
    return `${problem}${waiting}${form}`
  }
  /** The form's fields as PUT /egress/settings takes them */
  const listOf = text => String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const settingsBody = f => ({ base: listOf(f.base), never: listOf(f.never), new_mode: f.new_mode === 'monitor' ? 'monitor' : 'block', owners_may_monitor: f.owners_may_monitor === 'on' || f.owners_may_monitor === true })
  const savedNote = failed => failed.length ? `Saved. These gateways could not be told yet: ${failed.map(f => `${f.sandbox} (${f.error})`).join(', ')}` : 'Saved.'

  const api = { FILTERED, MODE_TEXT, PRIVATE_RANGES, ASK_TEXT, SANDBOX, isPrivate, target, egressTab, listEntries, allowDialog, allowBody, listDialog, waitingMark, counts, grown, noticeKeeper, noticeHtml, adminWaiting, settingsForm, settingsBody, savedNote }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mEgress = api
})(typeof window !== 'undefined' ? window : globalThis)
