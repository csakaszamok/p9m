// A sandbox's outgoing traffic (its panel's Outgoing tab), the admin's Settings → Outgoing traffic, the list's mark and
// the notice, as HTML built by pure functions (no DOM): P9mEgress in the browser, module.exports in Node for the tests.
// ui/app.js renders it and handles the clicks. Everything here but the sandbox's name comes from the sandbox or its
// agent (hosts, reasons, counts): every value goes through esc, in text and in attributes alike.
;(function (root) {
  const P = typeof module !== 'undefined' && module.exports ? require('./panel.js') : root.P9mPanel
  const { esc, moreList } = P

  /** What is and is not in force when the sandbox is not filtered: one sentence each */
  const FILTERED = {
    'no-gateway': 'An admin turned the firewall off for this sandbox: its outgoing traffic is not filtered at all, everything gets out (ping and UDP too), and nothing here is in force.',
    off: 'Outgoing traffic is not filtered on this server: everything gets out, and nothing here is in force.',
    'not-yet': 'This sandbox was made before outgoing traffic was filtered, and has not been moved over yet: everything gets out for now.',
    runtime: "This sandbox's runtime has no firewall: its outgoing traffic is not filtered, and everything gets out.",
  }
  const MODE_TEXT = {
    block: 'Block: only what is allowed gets out (the list below and the base list); the rest is refused and waits here.',
    monitor: 'Monitor: every connection gets out but to private addresses, and is listed here. Ping gets out only to what an admin allowed ping to, UDP (other than DNS) never, in either mode.',
  }
  const ASK_TEXT = 'Only an admin can allow this address (a private one, or one on the never list). Ask your admin: they see it in their list of what waits for an admin.'
  /** What the refused list is, over its lines; in monitor mode a refusal holds nothing back */
  const REFUSED_TEXT = {
    block: 'Refused by hand: these do not wait and make no notice. Remove forgets the refusal: the next time the sandbox tries it, it waits again.',
    monitor: 'Refused by hand. Monitor mode lets them out all the same, but private addresses; in block mode they are refused. Remove forgets the refusal.',
  }
  /** A waiting line that was an entry (services/egress/seen.ts) */
  const WAS = { removed: 'removed: it was allowed before', expired: 'its hour is over: it was allowed before' }
  const REASON = 200
  const NOTICE_NAMES = 3
  // A full sandbox name as the server makes them: anything else gets no button and no link
  const SANDBOX = /^[a-z0-9][a-z0-9_-]{0,127}$/
  // services/egress/addresses.ts PRIVATE_RANGES: the browser leaves out what it can tell an owner cannot allow
  const PRIVATE_RANGES = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
    '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']

  /** A target as text; a ping entry (ping: true, an admin's) as ping and its host */
  const target = t => t.ping ? `ping ${t.host}` : t.port === undefined || t.port === null ? String(t.host) : `${t.host}:${t.port}`
  const keyOf = t => `${t.ping ? 'ping|' : ''}${t.host}|${t.port ?? ''}`
  /** An IPv4 address (a range: its first) as a number, or null */
  function ipv4(host) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/\d{1,2})?$/.exec(String(host))
    if (!m || m.slice(1, 5).some(o => Number(o) > 255)) return null
    return m.slice(1, 5).reduce((a, o) => a * 256 + Number(o), 0)
  }
  /** Is ip (a number) in the range r? */
  const inRange = (ip, r) => {
    const [net, bits] = r.split('/'), block = 2 ** (32 - Number(bits))
    return Math.floor(ip / block) === Math.floor(ipv4(net) / block)
  }
  /** An IPv4 address or range the browser can tell is private (the server judges the rest: the host's own, names) */
  function isPrivate(host) {
    const ip = ipv4(host)
    return ip !== null && PRIVATE_RANGES.some(r => inRange(ip, r))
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
  /** A host as text: escaped, and breakable only after its dots and hyphens (never mid-label in a narrow panel) */
  const hostHtml = text => esc(text).replace(/([.-])/g, '$1<wbr>')
  /** A number that a poll changes in place (ui/app.js): its cell keyed by the line and the field */
  const live = (key, text) => `<span data-egress-live="${esc(key)}">${esc(text)}</span>`
  const attrs = t => `data-host="${esc(t.host)}"${t.port === undefined || t.port === null ? '' : ` data-port="${esc(t.port)}"`}${t.ping ? ' data-ping="true"' : ''}`
  /** sandbox: on the admin's page, the line's (a name SANDBOX matched); in a panel, the one shown */
  const button = (act, t, label, cls = 'link', sandbox = null, extra = '') => `<button type="button" class="${cls}"${sandbox ? ` data-sandbox="${esc(sandbox)}"` : ''} data-egress-act="${act}"${t ? ` ${attrs(t)}` : ''}${extra}>${label}</button>`

  /** A waiting line of a refused name lookup: a name (no address, no pattern), no port, refused at least once */
  const isLookup = w => (w.port === undefined || w.port === null) && w.folded === undefined && ipv4(w.host) === null
    && !String(w.host).startsWith('*.') && Number(w.count) > 0
  /** A waiting line's address, count, when, and the reason it was asked for with, as text */
  function lineText(w, now) {
    const k = `w|${keyOf(w)}|`
    const where = w.folded !== undefined ? ` <span class="muted">${live(`${k}folded`, plural(Number(w.folded), 'name'))} under it</span>` : ''
    const asked = w.asked ? `<div class="egress-reason muted">${w.asked.by === 'api' ? 'asked over the API' : 'asked from inside the sandbox'}: “${esc(cut(w.asked.reason))}”</div>` : ''
    // A refused lookup waits as the name alone (services/egress/dns.ts): allowing it opens connections, never ping
    const lookup = isLookup(w) ? `<div class="egress-reason muted">name lookup refused: allowing it lets connections to ${esc(w.host)} out, on the port you choose</div>` : ''
    const was = w.was ? `<div class="egress-reason muted">${WAS[w.was] ?? ''}</div>` : ''
    return `<td class="egress-host"><code>${hostHtml(target(w))}</code>${where}${was}${lookup}${asked}</td><td class="num">${live(`${k}count`, `${Number(w.count)}×`)}</td><td class="muted">${live(`${k}last`, ago(w.last, now))}</td>`
  }
  /** A refused line: its address, when it was refused, and how often and when it was tried since */
  function refusedText(x, now) {
    const k = `r|${keyOf(x)}|`
    return `<td class="egress-host"><code>${hostHtml(target(x))}</code><div class="egress-reason muted">${live(`${k}at`, `refused ${ago(x.at, now)}`)}</div></td><td class="num egress-since">${live(`${k}count`, Number(x.count) === 0 ? '0×' : `${Number(x.count)}× since`)}</td><td class="muted">${live(`${k}last`, x.last === undefined ? 'not tried since' : ago(x.last, now))}</td>`
  }
  /**
   * What can be done with a waiting line, or a refused one (refused: Remove in place of Refuse). may.admin: the caller
   * may open what only an admin can.
   */
  function lineActions(w, may, sandbox = null, refused = false) {
    if (!may.change) return ''
    const refuse = refused ? button('unrefuse', w, 'Remove', 'link', sandbox, ` aria-label="${esc(`Forget the refusal of ${target(w)}`)}"`) : button('refuse', w, 'Refuse', 'link', sandbox)
    // Ask says that the admin sees it waiting, which a refused one does not
    if (w.needs === 'admin' && !may.admin) return `<span class="egress-needs">needs an admin</span> ${refused ? '' : `${button('ask', w, 'Ask')} `}${refuse}`
    // A folded line is many names: each is allowed on its own (+ Add), or the pattern
    if (w.folded !== undefined) return refuse
    // An admin allowing a name refused as private: through the dialog, which says what such an entry opens
    const confirm = w.needs === 'admin' && may.admin && ipv4(w.host) === null ? ' data-confirm="name"' : ''
    return `${button('allow', w, 'Allow', 'link', sandbox, confirm)} ${button('hour', w, '1 hour', 'link', sandbox, confirm)} ${refuse}`
  }

  function waitingSection(v, ctx) {
    const rows = v.waiting.map(w => `<tr data-egress-line>${lineText(w, ctx.now)}<td class="egress-acts">${lineActions(w, v.may)}</td></tr>`)
    return `<h3>Waiting (${v.waiting.length})</h3>${rows.length
      ? `<table class="panel-table egress-table"><tbody${moreList('panel waiting', 'waiting addresses')}>${rows.join('')}</tbody></table>`
      : '<p class="muted">Nothing waits: nothing was refused lately.</p>'}`
  }

  /** What was refused by hand, under what waits; none, no section */
  function refusedSection(v, ctx) {
    if (!Array.isArray(v.refused) || !v.refused.length) return ''
    const rows = v.refused.map(x => `<tr data-egress-line>${refusedText(x, ctx.now)}<td class="egress-acts">${lineActions(x, v.may, null, true)}</td></tr>`)
    return `<h3>Refused (${v.refused.length})</h3><p class="muted">${REFUSED_TEXT[v.mode] ?? ''}</p><table class="panel-table egress-table"><tbody${moreList('panel refused', 'refused addresses')}>${rows.join('')}</tbody></table>`
  }

  function entriesSection(v, ctx) {
    const left = until => {
      const min = Math.max(1, Math.ceil((Date.parse(until) - (ctx.now ?? Date.now())) / 60000))
      return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min left` : `${plural(min, 'minute')} left`
    }
    const rows = v.entries.map(e => `<tr${ctx.fresh?.has(keyOf(e)) ? ' data-keep' : ''}><td class="egress-host"><code>${hostHtml(target(e))}</code>${e.port === undefined && !e.ping ? ' <span class="muted">ports 80 and 443</span>' : ''}</td>
      <td class="muted">${e.until ? live(`e|${keyOf(e)}|${e.by_admin ? 'admin' : 'own'}|left`, left(e.until)) : 'until removed'}${e.by_admin ? ' · by an admin' : ''}</td>
      <td class="egress-acts">${v.may.change && (!e.by_admin || v.may.admin) ? button('remove', e, 'Remove', 'link danger-link', null, ` aria-label="${esc(`Remove ${target(e)} from allowed`)}"`) : ''}</td></tr>`)
    const base = v.base_list
    const baseRow = `<tr data-more-skip><td><details class="egress-base" data-egress-keep="base"><summary>Base list (${base.entries.length})</summary><p class="muted">Allowed for every sandbox in block mode, set by the admin.</p><ul>${base.entries.map(b => `<li><code>${esc(b)}</code></li>`).join('')}</ul></details></td>
      <td>${base.on ? '<span class="ok">✓ on</span>' : '<span class="muted">off</span>'}</td>
      <td class="egress-acts">${v.may.change ? `<button type="button" class="link" data-egress-act="base" data-on="${base.on ? 'false' : 'true'}">${base.on ? 'Turn off' : 'Turn on'}</button>` : ''}</td></tr>`
    const add = v.may.change ? ` ${button('add', null, '+ Add')}` : ''
    return `<div class="egress-subhead"><h3>Allowed here</h3>${add}</div>${v.entries.length ? '' : '<p class="muted">Nothing allowed here yet.</p>'}<table class="panel-table egress-table"><tbody${moreList('panel allowed', 'allowed addresses')}>${rows.join('')}${baseRow}</tbody></table>`
  }

  function destinationsSection(v) {
    const rows = v.destinations.map(d => `<tr><td class="egress-host"><code>${hostHtml(target(d))}</code></td><td class="num">${live(`d|${keyOf(d)}|connections`, plural(Number(d.connections), 'connection'))}</td><td class="num">${live(`d|${keyOf(d)}|size`, size(Number(d.sent) + Number(d.received)))}</td></tr>`)
    const make = v.mode === 'monitor' && v.may.change && v.destinations.length
      ? `<div class="actions">${button('make-list', null, 'Make these the allow list', '')}</div><p class="muted">Allows each of these on its port and switches to block mode: from then on only they get out.</p>` : ''
    return `<h3>Where it talked to, 30 days</h3>${rows.length ? `<table class="panel-table egress-table"><tbody${moreList('panel destinations', 'destinations')}>${rows.join('')}</tbody></table>` : '<p class="muted">Nothing yet.</p>'}${make}`
  }

  /** A dropped line's key (shapeOf, the cells a poll changes) */
  const droppedKey = x => `x|${x.protocol}|${x.address}|${x.port ?? ''}`
  /** What was dropped, as text: ping → prog.hu (94.199.48.135); UDP port 9999 → 198.51.100.2 */
  function droppedText(x) {
    const what = x.protocol === 'icmp' ? 'ping' : x.protocol === 'udp' ? (x.port ? `UDP port ${Number(x.port)}` : 'UDP') : 'another protocol'
    const names = Array.isArray(x.names) ? x.names : []
    const named = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(', ')
    return `${what} → ${named ? `${named} (${x.address})` : x.address}`
  }
  /** What an admin's Allow ping on a dropped ping line allows: the names looked up for its address, else the address */
  const pingTargets = x => Array.isArray(x.names) && x.names.length ? x.names.map(String) : [String(x.address)]
  /** A dropped ping an admin may allow: to a public address (nothing allows ping to a private one) */
  const pingable = (x, may) => may.admin && may.change && x.protocol === 'icmp' && ipv4(x.address) !== null && !isPrivate(x.address)
  /**
   * What the gateway dropped by its own rules (GET's dropped): ping passes only to what an admin allowed ping to (an
   * admin gets Allow ping on a ping line), UDP and other protocols never; empty or not read, no section
   */
  function droppedSection(v, ctx) {
    if (!Array.isArray(v.dropped) || !v.dropped.length) return ''
    const allowPing = x => pingable(x, v.may) ? `<button type="button" class="link" data-egress-act="ping" data-names="${esc(pingTargets(x).join(','))}">Allow ping</button>` : ''
    const rows = v.dropped.map(x => `<tr><td class="egress-host"><code>${hostHtml(droppedText(x))}</code></td><td class="num">${live(`${droppedKey(x)}|count`, `${Number(x.count)}×`)}</td><td class="muted">${live(`${droppedKey(x)}|last`, ago(x.last, ctx.now))}</td><td class="egress-acts">${allowPing(x)}</td></tr>`)
    const off = v.may.admin
      ? `<p class="muted">Allow ping on a ping line allows ping to its names (or its address). Needs UDP? ${button('to-firewall', null, 'Firewall off', 'link')}, below: then nothing it sends out is filtered.</p>`
      : '<p class="muted">Only an admin can allow ping, or turn the firewall off for a sandbox that needs UDP.</p>'
    return `<h3>Dropped by the firewall (24 hours)</h3><p class="muted">Ping passes the firewall only to what an admin allowed ping to; UDP (other than DNS) and other protocols never pass, in either mode. These were dropped.</p>${off}<table class="panel-table egress-table"><tbody${moreList('panel dropped', 'dropped lines')}>${rows.join('')}</tbody></table>`
  }

  function modeSection(v) {
    const on = m => v.mode === m
    const switcher = v.may.change
      ? `<span class="muted">Mode:</span> <span class="mode-switch egress-mode" role="group" aria-label="Mode">${['block', 'monitor'].map(m => `<button type="button" aria-pressed="${on(m)}" data-egress-act="mode" data-mode="${m}"${m === 'monitor' && !v.may.monitor && !on(m) ? ' disabled' : ''}>${m === 'block' ? 'Block' : 'Monitor'}</button>`).join('')}</span>`
      : `<span class="muted">Mode: ${v.mode === 'block' ? 'Block' : 'Monitor'}</span>`
    const no = v.may.change && !v.may.monitor && v.mode === 'block' ? '<p class="muted">Only an admin can switch it to monitor mode.</p>' : ''
    const open = v.mode !== 'monitor' ? ''
      : v.may.admin ? `<p class="muted"><label class="check"><input type="checkbox" data-egress-act="private"${v.private_open ? ' checked' : ''}> Private addresses open too (only an admin sets this; block mode ends it)</label></p>`
      : v.private_open ? '<p><span class="warn">⚠ Private addresses are open too (set by an admin)</span></p>' : ''
    return `<div class="egress-subhead">${switcher}</div><p class="muted">${MODE_TEXT[v.mode] ?? ''}</p>${no}${open}`
  }

  /** No gateway, and back: an admin's alone (may.admin), on a filtered sandbox or one an admin took off its gateway */
  function gatewaySection(v, ctx) {
    if (!v.may.admin) return ''
    const on = v.filtered === 'no-gateway'
    if (!on && v.filtered !== 'yes') return ''
    // Under way (ctx.busy, the panel's action): it takes as long as a restart
    const busy = ctx.busy === (on ? 'gateway-on' : 'gateway-off')
    const label = busy ? gatewayConfirm('', on).busy : on ? 'Firewall on' : 'Firewall off'
    const button = `<button type="button"${on ? '' : ' class="danger"'} data-egress-act="gateway" data-on="${on}"${busy ? ' disabled' : ''}>${esc(label)}</button>`
    return on ? `<div class="actions">${button}</div>`
      : `<h3>Firewall</h3><p class="muted">UDP (other than DNS) never gets out through the firewall, ping only to what an admin allowed ping to. For a sandbox that needs more, turn its firewall off: then nothing it sends out is filtered or counted.</p><div class="actions">${button}</div>`
  }
  /** The confirmation before No gateway (on: false) or Put behind a gateway (on: true): what is lost, what restarts */
  function gatewayConfirm(short, on) {
    const anew = 'Its containers are made anew: running programs stop, and a running sandbox starts again at once.'
    return on
      ? { text: `Turn the firewall on for ${short}? Its saved rules are in force again from then on. ${anew}`, ok: 'Firewall on', busy: 'Turning its firewall on…', done: 'Firewall on: its rules are in force.' }
      : { text: `Turn the firewall off for ${short}? Its outgoing traffic is not filtered any more: every address gets out (ping and UDP too), its rules stay saved but are not in force, where it talked to is no longer counted, and what waits here means nothing until its firewall is on again. ${anew}`, ok: 'Firewall off', busy: 'Turning its firewall off…', done: 'Firewall off: nothing it sends out is filtered.' }
  }

  /**
   * The Outgoing tab. v: GET /sandboxes/:name/egress (EgressView); ctx: { now, error (the last action's, e.g. the
   * damaged settings' 503), warning (a saved change the gateway was not told of) }.
   */
  function egressTab(v, ctx = {}) {
    const lines = (ctx.error ? `<p class="error" data-egress-error role="alert">⚠ ${esc(ctx.error)}</p>` : '')
      + (ctx.warning ? `<p class="warn" role="status">⚠ ${esc(ctx.warning)}</p>` : '')
      + (ctx.note ? `<p class="muted" role="status">${esc(ctx.note)}</p>` : '')
    // Kept over the polls until the next action, or until it is dismissed
    const said = lines ? `<div class="egress-said">${lines}<button type="button" class="link" data-egress-act="dismiss" aria-label="Dismiss the message">Dismiss</button></div>` : ''
    if (v.filtered !== 'yes') {
      const kept = v.entries.length ? `<h3>Saved, not in force now</h3><ul class="egress-kept"${moreList('panel kept', 'saved entries')}>${v.entries.map(e => `<li><code>${hostHtml(target(e))}</code></li>`).join('')}</ul>` : ''
      // Why it is off: given to an admin only (off_why), an owner keeps the plain sentence
      const why = v.filtered === 'off' && v.off_why ? ` ${esc(v.off_why)}` : ''
      return `<div class="egress">${said}<p class="egress-off">${esc(FILTERED[v.filtered] ?? FILTERED.off)}${why}</p>${kept}${gatewaySection(v, ctx)}</div>`
    }
    return `<div class="egress">${said}${modeSection(v)}${waitingSection(v, ctx)}${refusedSection(v, ctx)}${entriesSection(v, ctx)}${destinationsSection(v)}${droppedSection(v, ctx)}${gatewaySection(v, ctx)}</div>`
  }

  /**
   * What a poll may change in place: counts, times, sizes. Anything else (a line, an entry, the mode, what may be done)
   * is the tab's shape: a new one is drawn anew.
   */
  function shapeOf(v) {
    const line = w => [keyOf(w), w.needs, w.folded !== undefined, w.asked ? [w.asked.by, w.asked.reason] : null]
    return JSON.stringify([v.filtered, v.mode, v.private_open, v.may, v.base_list,
      v.entries.map(e => [keyOf(e), e.until ?? null, e.by_admin]), v.waiting.map(line), (v.refused ?? []).map(line), v.destinations.map(keyOf),
      (v.dropped ?? []).map(x => [droppedKey(x), x.names ?? []])])
  }
  /** Each entry's key, to tell one just added (ctx.fresh of egressTab) */
  const entryKeys = v => v.entries.map(keyOf)
  /** A control of the tab, the same over a redraw: its act and what it acts on (a dataset) */
  const controlKey = d => [d.egressAct, d.sandbox, d.host, d.port, d.mode, d.ping, d.names].map(x => x ?? '').join('|')

  /** Does the line's host (a name, *.name, an address or range) cover this one? */
  function hostOver(of, dest) {
    const line = normal(of), host = normal(dest)
    if (line.startsWith('*.')) return host.endsWith(line.slice(1))
    const ip = line.includes('/') ? ipv4(host) : null
    return line === host || (ip !== null && ipv4(line) !== null && inRange(ip, line))
  }
  const noPort = t => t.port === undefined || t.port === null
  /** Does the refused line x cover the destination d, on its port (none: any)? */
  const refusedOver = (x, d) => (noPort(x) || Number(x.port) === Number(d.port)) && hostOver(x.host, d.host)
  /** Is d allowed already, by an entry or the base list while it is on? Without a port these are 80 and 443. */
  function allowedAlready(v, d) {
    const base = v.base_list.on ? v.base_list.entries.map(b => { const [host, port] = String(b).split(':'); return { host, port } }) : []
    return [...v.entries.filter(e => !e.ping), ...base]
      .some(e => (noPort(e) ? [80, 443].includes(Number(d.port)) : Number(e.port) === Number(d.port)) && hostOver(e.host, d.host))
  }

  /**
   * Make these the allow list: each destination on its port. allow: what will be allowed; admin: what only an admin
   * can (a private address, or what the waiting list already marks so), shown apart and left out for an owner; refused: what a person refused by hand, left out for
   * an admin too: monitor mode let it out all the same, and allowing it would forget the refusal.
   */
  function listPlan(v) {
    const seen = new Set(), allow = [], admin = [], refused = []
    const needsAdmin = new Set(v.waiting.filter(w => w.needs === 'admin').map(keyOf))
    for (const d of v.destinations) {
      if (seen.has(keyOf(d))) continue
      seen.add(keyOf(d))
      const t = { host: d.host, port: d.port }
      const over = (v.refused ?? []).filter(x => refusedOver(x, d))
      // Allowed meanwhile (one name under a refused *.name): it stays. Not one itself refused as private: an owner's
      // entry never opened that, and an admin's here would
      const isPrivateNow = over.some(x => x.needs === 'admin' && normal(x.host) === normal(d.host))
      if (over.length && (isPrivateNow || !allowedAlready(v, d))) refused.push(t)
      else (!v.may.admin && (isPrivate(d.host) || needsAdmin.has(keyOf(d))) ? admin : allow).push(t)
    }
    return { allow, admin, refused }
  }
  const normal = h => String(h ?? '').toLowerCase().replace(/\.$/, '')
  const same = (a, b) => normal(a.host) === normal(b.host) && (a.port ?? null) === (b.port ?? null)
  // The server refused an entry (400, 403); anything else (503, the network) stops the whole
  const refusal = e => e && (e.status === 400 || e.status === 403)
  /**
   * Saves the entries through save(batch) (POST entries, which refuses a whole batch at its first bad entry, naming
   * it). A named entry is taken out and the rest sent again; when the name is not one of ours (the server wrote it
   * otherwise) or that goes on too long, one at a time. Returns { saved, failed: [{entry, reason}], error? }: error
   * when something else than a refusal stopped it (what was not tried yet is neither saved nor failed).
   */
  async function saveList(entries, save, { batch = 200, tries = 10 } = {}) {
    const saved = [], failed = []
    const one = async x => {
      try { await save([x]); saved.push(x) } catch (e) { if (!refusal(e)) throw e; failed.push({ entry: x, reason: e.message }) }
    }
    try {
      for (let at = 0; at < entries.length; at += batch) {
        let chunk = entries.slice(at, at + batch)
        for (let n = 0; chunk.length; n++) {
          try { await save(chunk); saved.push(...chunk); break } catch (e) {
            if (!refusal(e)) throw e
            const i = n < tries && e.body && e.body.host !== undefined ? chunk.findIndex(x => same(x, e.body)) : -1
            if (i < 0) { for (const x of chunk) await one(x); break }
            failed.push({ entry: chunk[i], reason: e.message })
            chunk = chunk.filter((_, j) => j !== i)
          }
        }
      }
    } catch (e) { return { saved, failed, error: e.message } }
    return { saved, failed }
  }
  /** Whether every entry the dialog listed was saved: only then does the mode change */
  const listSaved = r => !r.error && !r.failed.length
  /** What the user reads when it was not */
  function listNote(r) {
    const why = r.failed.map(f => `${target(f.entry)} (${f.reason})`).join('; ')
    return `Still in monitor mode: ${r.error ? `saving stopped (${r.error})` : 'not all could be allowed'}.${why ? ` Refused: ${why}.` : ''}${r.saved.length ? ` Allowed meanwhile: ${r.saved.length}.` : ''}`
  }

  const radio = (value, label, on) => `<label class="check"><input type="radio" name="for" value="${value}"${on ? ' checked' : ''}> ${label}</label>`
  /**
   * The Allow dialog's fields. t: the waiting line ({host, port?}), or null for + Add (the host to type). privateName:
   * an admin allowing a name refused as private, whose entry opens what the name resolves to (decide.ts, step 2).
   * admin: + Add by an admin, who may make it a ping entry instead.
   */
  function allowDialog(t, { hour = false, privateName = false, admin = false } = {}) {
    const what = t
      ? `<p><code>${esc(target(t))}</code></p><input type="hidden" name="host" value="${esc(t.host)}">${t.port === undefined || t.port === null ? '' : `<input type="hidden" name="port" value="${esc(t.port)}">`}`
      : '<label>Name, address or range<input name="host" required maxlength="300" placeholder="api.example.com, *.example.com, 203.0.113.0/24" autocomplete="off" spellcheck="false"></label>'
    const port = t && t.port !== undefined && t.port !== null ? '<p class="muted">That port only.</p>'
      : `<div class="egress-ports" role="radiogroup" aria-label="Port">${[['443', '443 <small class="muted">https</small>'], ['80', '80 <small class="muted">http</small>'], ['both', '80 and 443'], ['other', 'Another port']].map(([v, l], i) => `<label class="check"><input type="radio" name="port" value="${v}"${i ? '' : ' checked'}> ${l}</label>`).join('')}<input name="port_other" type="number" min="1" max="65535" placeholder="8443" aria-label="The other port" inputmode="numeric"></div>`
    const note = t && privateName ? `<p class="muted">An admin's entry for a name opens whatever private address this name resolves to, now or later, on ${t.port === undefined || t.port === null ? 'the port you choose' : 'this port'}.</p>` : ''
    const ping = !t && admin ? '<label class="check"><input type="checkbox" name="ping" value="true"> Ping only <small class="muted">ping to this name, *.name or address passes, no connection; no port; only an admin allows it</small></label>' : ''
    return `<h2>${t ? 'Allow' : 'Allow an address'}</h2>${what}${port}${ping}${note}<div class="egress-for">${radio('', 'Until removed', !hour)}${radio('1h', 'For 1 hour', hour)}</div>`
  }
  /** The hosts of an Allow ping button (data-names): names, or an address */
  const pingHosts = names => String(names ?? '').split(',').map(h => h.trim()).filter(Boolean)
  /** Allow ping on a dropped line: what it allows, for good or 1 hour */
  function pingDialog(hosts, { hour = false } = {}) {
    return `<h2>Allow ping</h2><ul class="egress-confirm">${hosts.map(h => `<li><code>${hostHtml(`ping ${h}`)}</code></li>`).join('')}</ul>
      <p class="muted">Ping from this sandbox to ${hosts.length === 1 ? 'it' : 'them'} passes the firewall (to a name: the public addresses its lookups give); it opens no connection.</p>
      <div class="egress-for">${radio('', 'Until removed', !hour)}${radio('1h', 'For 1 hour', hour)}</div>`
  }
  /** The Allow ping dialog's fields as POST /sandboxes/:name/egress/entries takes them */
  const pingBody = (f, hosts) => ({ entries: hosts.map(host => ({ host, ping: true })), ...(f.for === '1h' ? { for: '1h' } : {}) })
  /** The dialog's fields as POST /sandboxes/:name/egress/entries takes them, or what is wrong. */
  function allowBody(f) {
    const host = String(f.host ?? '').trim()
    if (!host) return { error: 'Give a name, an address or a range' }
    // The port chosen: 443, 80, both (an entry without a port), or another, typed (its field shows, and counts, only then)
    const typed = f.port === 'other' ? String(f.port_other ?? '').trim() : ''
    const p = f.port === 'other' ? typed : String(f.port ?? '').trim() || '443'
    const forHour = f.for === '1h' ? { for: '1h' } : {}
    if (f.ping === 'true' || f.ping === true) return typed ? { error: 'Ping has no port: leave the port empty' } : { entries: [{ host, ping: true }], ...forHour }
    if (p !== 'both' && !(/^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535)) return { error: 'The port is a number from 1 to 65535' }
    return { entries: [{ host, ...(p === 'both' ? {} : { port: Number(p) }) }], ...forHour }
  }
  /** Make these the allow list: what will be allowed, and what only an admin can, before anything is saved. */
  function listDialog(plan) {
    const list = l => `<ul class="egress-confirm">${l.map(e => `<li><code>${hostHtml(target(e))}</code></li>`).join('')}</ul>`
    const admin = plan.admin.length ? `<p><span class="egress-needs">needs an admin</span> Only an admin can allow ${plan.admin.length === 1 ? 'this one: it is' : `these ${plan.admin.length}: they are`} left out, and refused in block mode. Ask your admin: they see ${plan.admin.length === 1 ? 'it' : 'them'} in their list of what waits for an admin.</p>${list(plan.admin)}` : ''
    const refused = plan.refused.length ? `<p><strong>${plan.refused.length} refused by hand, left out:</strong> the refusal stays, and block mode refuses ${plan.refused.length === 1 ? 'it' : 'them'}. To allow one, use Allow under Refused.</p>${list(plan.refused)}` : ''
    return `<h2>Make these the allow list</h2>
      <p>${plan.allow.length ? `These ${plural(plan.allow.length, 'address', 'addresses')} will be allowed, each on its port, and then the sandbox switches to block mode: anything else is refused from then on. If one cannot be allowed, the mode stays.` : 'Nothing to allow: the sandbox switches to block mode, and only the base list gets out.'}</p>
      ${plan.allow.length ? list(plan.allow) : ''}${admin}${refused}`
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
  /**
   * One poll of the list: which sandboxes to ask for their lines (at most `cap`, each a request), and the counts to
   * compare the next poll with: one grown but not asked keeps its old count, so the next poll asks for it.
   */
  function noticePlan(before, list, me, cap = 5) {
    const all = grown(before, list, me), fetch = all.slice(0, cap)
    const next = counts(list)
    for (const name of all.slice(cap)) next.set(name, before.get(name) ?? 0)
    return { fetch, counts: next }
  }
  const SEEN_SANDBOXES = 500
  function noticeKeeper(gap = 60_000) {
    // Per sandbox, the lines it has now: what left its list is forgotten (it is noticed again if it comes back)
    const seen = new Map(), pending = new Map()
    let last = -Infinity
    const mark = (name, lines) => {
      const before = seen.get(name) ?? new Set()
      seen.delete(name)
      seen.set(name, new Set(lines.map(keyOf)))
      if (seen.size > SEEN_SANDBOXES) seen.delete(seen.keys().next().value)
      return lines.filter(w => !before.has(keyOf(w)))
    }
    return {
      /** How many lines it remembers (for the tests: it never grows past the lists it was given) */
      size: () => [...seen.values()].reduce((n, set) => n + set.size, 0),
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
  /** What only an admin can open, from every sandbox, waiting and refused: w is GET /egress/waiting ({waiting, more, refused, refused_more}); ctx: { shortName, now } */
  function adminWaiting(w, ctx = {}) {
    const short = n => esc(ctx.shortName ? ctx.shortName(n) : n)
    const may = { change: true, admin: true }
    const row = (x, text, refused) => {
      const acts = SANDBOX.test(x.sandbox) ? lineActions(x, may, x.sandbox, refused) : ''
      return `<tr data-egress-line><td>${short(x.sandbox)} <span class="muted">${esc((x.owner || 'admin') === 'admin' ? 'admin API' : x.owner)}</span></td>${text(x, ctx.now)}<td class="egress-acts">${acts}</td></tr>`
    }
    const table = (rows, key, what) => `<table class="grid egress-table"><thead><tr><th>Sandbox</th><th>Address</th><th>Times</th><th>Last</th><th></th></tr></thead><tbody${moreList(key, what)}>${rows.join('')}</tbody></table>`
    const rows = w.waiting.map(x => row(x, lineText, false))
    const refused = (w.refused ?? []).map(x => row(x, refusedText, true))
    return `<h2>Waiting for an admin (${w.waiting.length})</h2>
      <p class="muted">Private addresses, the host's own, and what is on the never list: refused in every sandbox until an admin allows them there.</p>
      ${rows.length ? table(rows, 'egress admin waiting', 'waiting addresses') : '<p class="muted">Nothing waits for an admin.</p>'}
      ${w.more ? '<p class="muted">Only the newest 1000 are shown: allow or refuse some to see the rest.</p>' : ''}
      ${refused.length ? `<h3>Refused (${refused.length})</h3><p class="muted">Refused by hand, by an admin or the sandbox's owner: they do not wait here. Remove forgets the refusal: the next time the sandbox tries it, it waits again.</p>${table(refused, 'egress admin refused', 'refused addresses')}` : ''}
      ${w.refused_more ? '<p class="muted">Only the newest 1000 are shown.</p>' : ''}`
  }
  const OFF_TEXT = 'Outgoing traffic is not filtered on this server: nothing below is in force, nothing is caught or counted.'
  /** The admin page's word on the firewall itself (GET /egress/settings firewall): nothing while it is active. */
  function firewallNote(f) {
    if (!f || f.status === 'active') return ''
    if (f.status === 'pending') return `<p class="warn" role="alert">⚠ ${esc(f.why || 'The egress firewall is not ready yet.')}</p>`
    return `<p class="error" role="alert">⚠ ${OFF_TEXT}${f.why ? ` ${esc(f.why)}` : ''}</p>`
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
    return `<div data-egress-firewall>${firewallNote(settings.firewall)}</div>${problem}${waiting}${form}`
  }
  /** The form's fields as PUT /egress/settings takes them */
  const listOf = text => String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const settingsBody = f => ({ base: listOf(f.base), never: listOf(f.never), new_mode: f.new_mode === 'monitor' ? 'monitor' : 'block', owners_may_monitor: f.owners_may_monitor === 'on' || f.owners_may_monitor === true })
  const savedNote = failed => failed.length ? `Saved. These gateways could not be told yet: ${failed.map(f => `${f.sandbox} (${f.error})`).join(', ')}` : 'Saved.'

  const api = { entryKeys, FILTERED, MODE_TEXT, gatewayConfirm, PRIVATE_RANGES, REFUSED_TEXT, shapeOf, controlKey, listPlan, saveList, listSaved, listNote, noticePlan, ASK_TEXT, WAS, SANDBOX, isPrivate, target, egressTab, allowDialog, allowBody, pingDialog, pingBody, pingHosts, listDialog, waitingMark, counts, grown, noticeKeeper, noticeHtml, adminWaiting, firewallNote, settingsForm, settingsBody, savedNote }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mEgress = api
})(typeof window !== 'undefined' ? window : globalThis)
