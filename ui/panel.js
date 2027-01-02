// The sandbox details panel as HTML, built by pure functions (no DOM): P9mPanel in the browser,
// module.exports in Node for the tests. ui/app.js renders it and handles the clicks.
;(function (root) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const TABS = [['apps', 'App ports'], ['containers', 'Containers'], ['access', 'Access'], ['egress', 'Outgoing'], ['keys', 'Keys'], ['files', 'Files'], ['resources', 'Resources'], ['registry', 'Registry'], ['settings', 'Details']]

  const statusLabel = s => ({ exited: 'asleep', created: 'asleep', deep_sleep: 'deep sleep', starting: 'creating…', creating: 'creating…' }[s] || s)
  // A stopped sandbox whose last start failed is not asleep; "created" (recreated, never started) is asleep
  const statusClass = s => s.start_error ? 'failed' : s.status === 'created' ? 'exited' : s.status

  function remaining(iso, now = Date.now()) {
    const ms = Date.parse(iso) - now
    if (isNaN(ms)) return ''
    if (ms <= 0) return 'any moment now'
    const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60)
    if (d > 0) return `${d} d ${h} h`
    if (h > 0) return `${h} h ${m} min`
    return `${m}:${String(s % 60).padStart(2, '0')}`
  }
  /**
   * The sandbox list's free-text filter: every word must appear somewhere in the sandbox's name, title, owner,
   * status, template, runtime or its apps (service or address); case does not matter.
   */
  function matchesFilter(s, text) {
    const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return true
    const hay = [s.name, s.title, s.owner, s.status, statusLabel(s.status), s.start_error ? 'failed' : '', s.locked ? 'locked' : '', s.template, s.runtime,
      ...(s.apps || []).flatMap(a => [a.service, a.url])].filter(Boolean).join(' ').toLowerCase()
    return words.every(w => hay.includes(w))
  }
  const countdown = (iso, now) => `<span data-until="${esc(iso)}">${esc(remaining(iso, now))}</span>`
  // The list's Deep sleep in cell. Asleep is exited, or created: an image migration makes an asleep sandbox anew
  // without starting it (the details panel counts down for both)
  function deepSleepCell(s, now) {
    if (s.deep_sleep_after === 'off') return '<span class="muted">never</span>'
    if ((s.status === 'exited' || s.status === 'created') && s.deep_sleep_at) return countdown(s.deep_sleep_at, now)
    if (s.status === 'running' && s.deep_sleep_after) return `<span class="muted">${esc(s.deep_sleep_after)} after sleep</span>`
    return '<span class="muted">—</span>'
  }
  // Since a time (ms), as m:ss: a create's stopwatch, ticked by ui/app.js (data-since)
  function elapsed(since, now) {
    const sec = Math.max(0, Math.floor(((now ?? Date.now()) - since) / 1000))
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
  }
  const stopwatch = (since, now) => `<span data-since="${Number(since)}">${elapsed(since, now)}</span>`
  // The details page's heading: gets the focus when it opens, and again when it is drawn anew (ui/app.js)
  const title = (name, ctx, called) => `<h1 id="details-title" tabindex="-1">${nameHtml(name, called, ctx.shortName)}</h1>`
  /** A sandbox's title with its name after it, or its name alone: the name is what addresses and commands have */
  const nameHtml = (name, called, shortName) => called ? `<bdi>${esc(called)}</bdi> <span class="muted sbx-id">${esc(shortName(name))}</span>` : esc(shortName(name))
  /** The same as plain text, for a question or a label */
  const nameText = (name, called, shortName) => called ? `${called} (${shortName(name)})` : shortName(name)
  /** Nothing (more) to show of it: archived meanwhile, or a name not in this list. */
  const gonePanel = (name, text, ctx) => `<div class="panel-head">${title(name, ctx)}</div><p class="muted" role="status">${esc(text)}</p>`
  /** The panel of a sandbox being created from this page: a stopwatch from when it was asked for. */
  const creatingPanel = (name, since, ctx) => `${title(name, ctx)}<p class="muted">Creating… ${stopwatch(since, ctx.now)}</p>`
  // How long a create took: 42 s, 1 min 5 s
  function duration(ms) {
    const sec = Math.round(ms / 1000)
    return sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min${sec % 60 ? ` ${sec % 60} s` : ''}`
  }

  /**
   * While a sandbox wakes: a stopwatch from the click, and how long its last wakes from where it wakes from (wake_s:
   * deep sleep, or sleep) took on average. Not measured yet: in the panel, the deep-sleep hint.
   */
  function wakingHtml(s, since, opts = {}) {
    const usual = s?.wake_s?.[s.status === 'deep_sleep' ? 'deep_sleep' : 'sleep']
    const after = typeof usual === 'number' && Number.isFinite(usual) && usual > 0 ? ` (usually ~${esc(duration(usual * 1000))})`
      : opts.panel ? ' (from deep sleep this takes up to a minute)' : ''
    return `waking… ${stopwatch(since, opts.now)}${after}`
  }

  const GB = 1024 ** 3
  // Decimal, as Docker and the cleaning's own line print sizes
  const fmtFreed = b => {
    const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB']
    let i = 0
    while (i < 5 && b >= 999.5) { b /= 1000; i++ }
    return `${Number(b.toPrecision(3))} ${units[i]}`
  }
  const fmtBytes = b => b >= GB ? `${(b / GB).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.round(b / 1024 ** 2)} MB`
  function meter(used, max) {
    const pct = max ? Math.min(100, Math.round(used / max * 100)) : 0
    return `<span class="meter ${pct >= 95 ? 'hot' : pct >= 80 ? 'warm' : ''}"><span style="width:${pct}%"></span></span>`
  }

  // My sandboxes' running line (GET /me): the guarantee, and how far above it while the server has room
  function quotaLine(me) {
    const max = me.max_running === undefined ? me.quota : me.max_running
    if (max === me.quota) return { text: `Running ${me.sandbox_count} / ${me.quota}`, title: '' }
    const more = max === null ? 'more' : `up to ${max}`
    return { text: `Running ${me.sandbox_count} / ${me.quota} · ${more}`, title: `${me.quota} running sandbox${me.quota === 1 ? '' : 'es'} guaranteed; ${more} while the server has room` }
  }

  // The server's places in the topbar (GET /me server_places): like the sign-in page, orange from 90%, red when full
  function placesBadge(sp) {
    if (!sp) return null
    const free = Math.max(0, sp.limit - sp.used)
    const state = free === 0 ? 'full' : sp.used / sp.limit >= 0.9 ? 'warn' : ''
    return { text: `${sp.used} / ${sp.limit} places`, state,
      title: `Sandbox places on the server: ${sp.used} taken, ${free} free (running and asleep sandboxes; deep sleep holds none)` }
  }

  // Portainer's address only while it is one of the links: published on 127.0.0.1 it is private to the sandbox
  function portainerShown(s, extras) {
    if (!extras.portainer_url) return false
    // By name: a port belongs to http or https, and the address keeps the one it was made with
    try { return (s.tunnel_urls || []).map(u => u.toLowerCase().replace(/:\d+$/, '')).includes(new URL(extras.portainer_url).hostname) } catch { return false }
  }

  // Docker says "2026-10-04 13:02:34.871 +0000 UTC", which Date.parse does not read
  function parseCreated(str) {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) ([+-]\d{2})(\d{2})/.exec(String(str ?? ''))
    const t = m ? Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) : Date.parse(str)
    return isNaN(t) ? null : new Date(t)
  }
  function relativeAge(date, now = Date.now()) {
    const min = Math.max(0, Math.floor((now - date.getTime()) / 60000))
    if (min < 1) return 'just now'
    if (min < 60) return `${min} min ago`
    if (min < 1440) return `${Math.floor(min / 60)} h ago`
    return `${Math.floor(min / 1440)} d ago`
  }

  // What the total is made of: "1.2 GB: inner Docker 143 MB, /root 900 MB, containers 10 MB" (a volume by where the
  // sandbox sees it, else its name), or '' before the parts were measured
  function diskBreakdown(d) {
    const parts = d.parts ? Object.entries(d.parts) : []
    if (!parts.length) return ''
    const rank = ([n]) => n === 'docker_data' ? 0 : n === 'containers' ? 2 : 1
    const label = n => n === 'docker_data' ? 'inner Docker' : n === 'containers' ? 'containers' : (d.paths || {})[n] || n
    return `${fmtBytes(d.used)}: ${parts.sort((a, b) => rank(a) - rank(b)).map(([n, b]) => `${label(n)} ${fmtBytes(b)}`).join(', ')}`
  }

  // d.hard: the kernel holds the sandbox to its limit, and to a number of files; without it the limit only warns
  const shareOf = (used, max) => max ? Math.round(used / max * 100) : 0
  const filesShare = d => d.hard ? shareOf(d.hard.files, d.hard.files_held) : 0
  /** 2: 95% of its disk limit or more, 1: 80%, else 0; the meter's colours */
  function diskLevel(d) {
    const share = d && d.used !== null ? Math.max(shareOf(d.used, d.limit), filesShare(d)) : 0
    return share >= 95 ? 2 : share >= 80 ? 1 : 0
  }
  /** Marked with ⚠: over its limit, or soon it cannot write any more */
  const diskMarked = d => !!d && (d.over || !!d.hard && diskLevel(d) === 2)
  /** What is wrong and what to do, as text; '' for nothing */
  function diskAdvice(d) {
    const level = diskLevel(d)
    if (d.over && !d.hard) return 'Over its disk limit: clean up unused images and volumes in the sandbox (docker system prune). Nothing is stopped.'
    if (!d.hard || !level) return ''
    const what = d.over ? 'Over its disk limit' : level === 2 ? 'Almost full' : 'Filling up'
    const end = !d.over && filesShare(d) > shareOf(d.used, d.limit)
      ? `it has ${d.hard.files.toLocaleString('en')} files, and ${d.hard.files_held.toLocaleString('en')} are the most it can have`
      : `at ${fmtBytes(d.hard.held)} nothing more can be written`
    return `${what}: ${end}. Delete what is not needed, such as unused images and volumes in the sandbox (docker system prune), or have the admin raise its limit.`
  }
  /** On a server with hard limits: this one's, or that of some of its files, comes with its next start */
  const diskWaits = d => !d.waits ? '' : d.hard ? 'Some of its files do not count yet: they do from its next start.' : 'Its disk limit only warns until its next start.'

  /** Under the limit's field: what the limit does to this sandbox */
  const diskLimitKind = d => d.hard ? 'counts at once: above it nothing more can be written' : d.waits ? 'a warning only until its next start, then a hard limit' : 'a warning only: nothing is stopped or refused'

  // The list's Disk cell: the kernel's count, or the last background measurement (du of its volumes and its containers'
  // writable layers, at most every 15 min while it runs, a large one less often), never waited for
  function diskCell(s, now = Date.now()) {
    const d = s.disk
    if (!d) return '<span class="muted">—</span>'
    if (d.used === null) return '<span class="muted" title="measured in the background, within a few minutes">measuring…</span>'
    const at = d.measured_at && !d.hard ? parseCreated(d.measured_at) : null
    const title = [`${fmtBytes(d.used)} of ${fmtBytes(d.limit)}${at ? `, measured ${relativeAge(at, now)}` : ''}`, diskBreakdown(d), diskAdvice(d), diskWaits(d)].filter(Boolean).join('\n')
    return `<span${['', ' class="warn"', ' class="disk-full"'][diskLevel(d)]} title="${esc(title)}">${diskMarked(d) ? '⚠ ' : ''}${fmtBytes(d.used)}</span>`
  }

  // ---------- sortable tables: a column is { label, value(row), desc, cls, title } ----------
  // value: what it sorts by (a column without one does not sort); desc: its first click puts the largest first.
  // sort is { key: a column's label, desc }, or null for the table's own order.
  const timeValue = iso => { const d = iso ? parseCreated(iso) : null; return d ? d.getTime() : null }
  const compare = (a, b) => typeof a === 'string' && typeof b === 'string'
    ? a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
    : a < b ? -1 : a > b ? 1 : 0

  /** The rows in the sort's order, a new list; those without a value last both ways, equal ones in the order they came. */
  function sortRows(rows, cols, sort) {
    const col = sort && cols.find(c => c.label === sort.key && c.value)
    if (!col) return rows
    const none = v => v === null || v === undefined || v === '' || Number.isNaN(v)
    return rows.map(row => [row, col.value(row)])
      .sort(([, a], [, b]) => none(a) || none(b) ? Number(none(a)) - Number(none(b)) : sort.desc ? compare(b, a) : compare(a, b))
      .map(([row]) => row)
  }

  /** Whether one of these fields holds something typed that leaving would lose (the Ports editor keeps a draft). */
  const hasTyped = fields => [...fields].some(f => !['checkbox', 'radio', 'file', 'hidden'].includes(f.type) && f.value !== f.defaultValue && !f.closest('[data-ports-form]'))

  /** After a click on a column's head: its own direction first, then the other way round, then the table's own order. */
  function nextSort(sort, key, descFirst) {
    if (!sort || sort.key !== key) return { key, desc: descFirst }
    return sort.desc === descFirst ? { key, desc: !descFirst } : null
  }
  /** A table's head; a column that sorts is a button (data-sort, ui/app.js). */
  function headRow(table, cols, sort) {
    return `<tr>${cols.map(c => {
      const attrs = `${c.cls ? ` class="${c.cls}"` : ''}${c.title ? ` title="${esc(c.title)}"` : ''}`
      if (!c.value) return `<th${attrs}>${esc(c.label)}</th>`
      const on = sort && sort.key === c.label
      return `<th${attrs}${on ? ` aria-sort="${sort.desc ? 'descending' : 'ascending'}"` : ''}><button type="button" class="sort" data-sort="${table}" data-sort-key="${esc(c.label)}"${c.desc ? ' data-sort-desc' : ''}>${esc(c.label)}</button></th>`
    }).join('')}</tr>`
  }
  const STATUS_ORDER = ['creating', 'running', 'exited', 'deep_sleep']
  /** Failed to start first, then running, asleep, deep sleep; a status not known here last */
  const statusValue = s => {
    if (s.start_error) return -1
    const i = STATUS_ORDER.indexOf(s.status === 'created' ? 'exited' : s.status)
    return i < 0 ? STATUS_ORDER.length : i
  }
  const ownerName = o => (o || 'admin') === 'admin' ? 'admin API' : o
  const diskValue = s => s.disk ? s.disk.used : null
  /** The sandbox list's columns. Simple view hides those of class adv (style.css) */
  function sandboxColumns(view, shortName) {
    return [
      { label: 'Name', value: s => s.title || shortName(s.name) },
      ...(view === 'all' ? [{ label: 'Owner', value: s => ownerName(s.owner) }] : []),
      { label: 'Status', value: statusValue },
      // The soonest first; never (off) after every time
      { label: 'Sleeps in', value: s => s.idle_timeout === 'off' ? Infinity : s.status !== 'running' ? null : s.stops_at ? timeValue(s.stops_at) : s.going_to_sleep ? 0 : null },
      { label: 'Deep sleep in', cls: 'adv', value: s => s.deep_sleep_after === 'off' ? Infinity : s.status === 'exited' || s.status === 'created' ? timeValue(s.deep_sleep_at) : null },
      { label: 'CPU · Mem', cls: 'adv', desc: true, title: 'Sorts by CPU', value: s => s.status === 'running' && s.usage && s.limits ? s.usage.cpu / s.limits.cpus : null },
      { label: 'Disk', desc: true, value: diskValue },
      { label: 'Template', cls: 'adv', value: s => [s.runtime, s.template].filter(Boolean).join(' · ') },
      { label: 'Created', desc: true, value: s => timeValue(s.created_at) },
    ]
  }
  function tokenColumns(isAdmin, shortName) {
    return [
      { label: 'Name', value: t => t.name }, { label: 'Token' },
      ...(isAdmin ? [{ label: 'Owner', value: t => t.owner }] : []),
      { label: 'Access', value: t => t.kind === 'creator' ? 'Claude desktop' : t.sandbox ? shortName(t.sandbox) : 'all sandboxes' },
      { label: 'Created', desc: true, value: t => timeValue(t.created_at) },
      { label: 'Expires', value: t => t.expires_at ? timeValue(t.expires_at) : Infinity },
      { label: 'Last used', desc: true, value: t => timeValue(t.last_used_at) }, { label: '' },
    ]
  }
  const SSH_KEY_COLUMNS = [
    { label: 'Name', value: k => k.name }, { label: 'Type', value: k => k.type }, { label: 'Fingerprint' },
    { label: 'Added', desc: true, value: k => timeValue(k.created_at) }, { label: '' },
  ]

  /** What one opens: its user's all, or a sandbox's apps */
  const certificateOpens = c => !c.sandbox ? 'Everything' : c.program ? `${c.sandbox} (a program)` : c.sandbox
  function certificateColumns(isAdmin) {
    return [
      { label: 'Device', value: c => c.name }, ...(isAdmin ? [{ label: 'User', value: c => c.owner }] : []),
      { label: 'Opens', value: certificateOpens }, { label: 'Created', desc: true, value: c => timeValue(c.created_at) }, { label: 'Expires', value: c => timeValue(c.expires_at) },
      { label: 'State', value: c => certificateState(c) }, { label: '' },
    ]
  }
  function invitationColumns(isAdmin) {
    return [
      { label: 'Device', value: c => c.name }, ...(isAdmin ? [{ label: 'User', value: c => c.owner }] : []),
      { label: 'Opens', value: certificateOpens }, { label: 'Created', desc: true, value: c => timeValue(c.created_at) }, { label: 'Works until', value: c => timeValue(c.expires_at) }, { label: '' },
    ]
  }
  /** goes: the server deletes them by itself some day */
  function archiveColumns(isAdmin, goes) {
    return [
      { label: 'Name', value: a => a.title || a.name }, ...(isAdmin ? [{ label: 'Owner', value: a => a.owner }] : []), { label: 'Archived', desc: true, value: a => timeValue(a.archived_at) },
      { label: 'Size', desc: true, value: a => a.size ?? -1 }, { label: 'Images, backups', title: 'What else is left of it, beside its settings and data: the images it pushed to the registry, and its backups', value: a => archiveKept(a) }, ...(goes ? [{ label: 'Deleted on', title: 'When the server deletes it for good by itself', value: a => timeValue(a.deletes_at) }] : []), { label: '' },
    ]
  }
  /** For the question before archiving; days: ARCHIVE_KEEP, '' for ever */
  const keptAs = days => days ? `kept under Archived for ${days} day${days === '1' ? '' : 's'}, then deleted for good` : 'kept under Archived'
  /** The day the server deletes a removed sandbox's images by itself, if it does. A day that is over: something is in the way, or it is about to */
  const untilDay = (at, now = Date.now()) => at && Date.parse(at) > now ? ` until ${new Date(at).toLocaleDateString()}` : ''
  /** What else is left of an archived sandbox, in words */
  const archiveKept = a => [a.images ? `images${untilDay(a.images_until)}` : '', a.backups ? backupCount(a.backups) : ''].filter(Boolean).join(', ')
  /** When the server deletes it by itself, from now. At the last its delete may wait for something, so no hour is named */
  function goesIn(at, now = Date.now()) {
    const days = Math.ceil((timeValue(at) - now) / 864e5)
    return days <= 0 ? 'soon' : days === 1 ? 'within a day' : `in ${days} days`
  }
  /** For the question before several are deleted for good: what they are together, and which boxes there are */
  function archivesPicked(list) {
    const backups = list.reduce((n, a) => n + a.backups, 0)
    return { count: list.length, size: fmtBytes(list.reduce((n, a) => n + (a.size ?? 0), 0)), unknown: list.some(a => a.size === null), images: list.some(a => a.images), backups, parts: list.some(a => a.parts) }
  }
  const backupCount = n => `${n} backup${n === 1 ? '' : 's'}`
  /** The sizes together, for the page's head */
  function archiveTotal(list) {
    if (!list.length) return ''
    return `${list.length} archived · ${fmtBytes(list.reduce((n, a) => n + (a.size ?? 0), 0))}`
  }
  const certificateState = (c, now = Date.now()) => c.revoked_at ? 'revoked' : Date.parse(c.expires_at) <= now ? 'expired' : 'valid'
  /** Why a level is grey on the admin's mTLS certificates page; '' when none is */
  const certificateNote = s => !s.shown
    ? 'What is grey cannot be chosen from here: this browser came without a valid certificate of yours, and turning it on would lock you out. Make one for the account you are signed in with, put it on this device, close the browser completely and open this page again over HTTPS: the browser then offers it.'
    : s.required ? '' : 'The last one can be chosen once everyone is asked: let everybody try their certificate first.'
  /** The way back in, for who has no certificate that works any more */
  const CERTIFICATES_OFF = 'docker compose exec p9m-executor node /app/scripts/certificates.mjs off'
  /**
   * Whether the server asks for one: a single setting of three levels, each stricter than the one before. on: it stands
   * there now. ask: the question before going there, and ok the words on its button. grey: it cannot be chosen now
   */
  function certificateLevels(s) {
    const now = s.strict ? 'strict' : s.required ? 'ask' : 'off'
    return [
      { value: 'off', label: 'Do not ask for a certificate', text: 'The password, or the provider, is enough to sign in.', set: { required: false }, ok: 'Stop asking',
        ask: 'Stop asking for a certificate? The password, or the provider, is then enough to sign in again.' },
      { value: 'ask', label: 'Ask everyone for a certificate', text: 'Without one the console, the Hub and the apps do not open, and no access token works. The sign-in page still answers anyone.', set: { required: true, strict: false }, none: !s.shown,
        ...(s.strict ? { ok: 'Only ask', ask: 'Let everyone as far as the sign-in page again? Signing in, the apps and access tokens still need a certificate. SSH and the other -tcp addresses of the sandboxes no longer do, and the -docker addresses open again.' }
          : { ok: 'Ask everyone', ask: "Ask everyone for a certificate? Whoever has none on their device is out at once: of the console, the Hub and all the apps, the public ones too, also those signed in now. Programs need one too: every access token, ADMIN_TOKEN, MCP, docker login from outside, and what calls an app. Only what runs inside a sandbox goes on with that sandbox's own token, and SSH as before." }) },
      { value: 'strict', label: 'Let nobody in without one', text: 'From outside not even a sign-in page answers. SSH into a sandbox and its other -tcp addresses ask for one too. The -docker addresses are closed.', set: { required: true, strict: true }, none: !s.shown || !s.required, ok: 'Let nobody in',
        ask: `Let nobody in without a certificate? A device that has none, or an expired one, does not get as far as the sign-in page; a revoked one is refused. SSH into the sandboxes and their other -tcp addresses then need a certificate too: open connections end at once, and Connect… in a sandbox shows the new commands. What stops, with a certificate too: docker commands from your computer (the -docker addresses), the Claude desktop app's sessions in the sandboxes, and Windows' own ssh into them. What stops besides: the claude.ai connector, webhooks, feed readers, and a sandbox that calls another one's app at its public address. The terminal in the browser goes on, and so does SSH to the server itself. The way back, if no certificate works any more, is on the server: ${CERTIFICATES_OFF}` },
    ].map(({ none, ...l }) => ({ ...l, on: l.value === now, grey: !!none && l.value !== now }))
  }
  /** The downloaded file's name: the device's, in characters every system takes */
  const certificateFile = name => `p9m-${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'certificate'}.p12`

  const firstLabel = host => String(host).toLowerCase().split('.')[0].split(':')[0]

  /** One row per app link, with the TLS TCP address of the same port; TCP addresses without a link get their own row. */
  function appRows(s) {
    const apps = new Map((s.apps || []).map(a => [a.url, a]))
    const tcp = [...(s.tcp_addresses || (s.tcp_urls || []).map(address => ({ address })))]
    const rows = (s.tunnel_urls || []).map(url => {
      const a = apps.get(url) || {}
      const i = tcp.findIndex(t => firstLabel(t.address) === `${firstLabel(url)}-tcp`)
      const own = i >= 0 ? tcp.splice(i, 1)[0] : null
      return { service: a.service || firstLabel(url), project: a.project, url, answers: a.answers ?? null, ...(a.access ? { access: a.access } : {}), ...(a.allow ? { allow: a.allow } : {}), ...(a.invited_needs_hub ? { invited_needs_hub: true } : {}), ...(a.also ? { also: a.also } : {}), tcp: own }
    })
    // A service name in more than one compose project (web in each): the project in front tells them apart
    const projectsOf = new Map()
    for (const r of rows) if (r.project) projectsOf.set(r.service, new Set([...(projectsOf.get(r.service) || []), r.project]))
    for (const r of rows) {
      if (r.project && projectsOf.get(r.service).size > 1) r.service = `${r.project} / ${r.service}`
      delete r.project
    }
    for (const t of tcp) rows.push({ service: firstLabel(t.address).replace(/-tcp$/, ''), url: null, answers: null, tcp: t })
    return rows
  }

  // The apps' sign-in is on USER_HOST; who sees this page is signed in on UI_HOST, maybe only there: the link goes
  // through /auth/app/start on this page's host, which hands the app a ticket from the session here
  const appHref = url => `/auth/app/start?rd=${encodeURIComponent(new URL(url).toString())}`

  const copyButton = text => `<button class="link copy-btn" data-copy-text="${esc(text)}" title="Copy">copy</button>`
  const secret = value => `<span class="muted" data-secret-mask>••••••••</span><code data-secret hidden>${esc(value)}</code> <button class="link" data-show>show</button> ${copyButton(value)}`
  const table = (head, rows, cls = '', attrs = '') => `<table class="panel-table ${cls}">${head ? `<thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead>` : ''}<tbody${attrs}>${rows.join('')}</tbody></table>`
  /** A list that shows its first rows and More (ui/more.js): on the element whose children are the rows */
  const moreList = (key, what) => ` data-more="${esc(key)}" data-more-what="${esc(what)}"`
  const keepRow = keep => keep ? ' data-keep' : ''
  const kv = (k, v) => `<tr><td class="k">${k}</td><td>${v}</td></tr>`

  // "3 weeks ago" from an ISO time, by the page's clock
  function ago(iso, now) {
    const sec = Math.max(0, ((now ?? Date.now()) - Date.parse(iso)) / 1000)
    const n = (v, unit) => `${v} ${unit}${v === 1 ? '' : 's'} ago`
    if (sec < 60) return 'just now'
    if (sec < 3600) return `${Math.round(sec / 60)} min ago`
    if (sec < 86400) return `${Math.round(sec / 3600)} h ago`
    const d = sec / 86400
    if (d < 14) return n(Math.round(d), 'day')
    if (d < 60) return n(Math.round(d / 7), 'week')
    if (d < 365) return n(Math.round(d / 30), 'month')
    return n(Math.round(d / 365), 'year')
  }

  // Locked (GET /sandboxes, locked): once it sleeps nothing wakes it. A padlock and the word, not color alone
  const PADLOCK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2h.5A1.5 1.5 0 0 1 13.5 8.5v4A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5v-4A1.5 1.5 0 0 1 4 7h.5Zm1.5 0h4V5a2 2 0 1 0-4 0v2Z"/></svg>'
  const lockMark = s => s.locked ? `<span class="lock-mark">${PADLOCK}locked</span>` : ''
  // It does not run, so nothing can wake it (being created it is still on its way up)
  const sealed = s => !!s.locked && !['running', 'starting', 'creating'].includes(s.status)
  function lockLine(s) {
    const { role, by, at } = s.locked
    const since = at ? ` on ${esc(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at)))}` : ''
    return `Locked by ${by ? esc(by) : role === 'admin' ? 'an admin' : 'its owner'}${since}: ${sealed(s) ? 'nothing wakes it until it is unlocked' : 'once it sleeps, nothing wakes it'}`
  }

  // What /login leaves in the sandbox (claude_login): asleep, what the last check found; only a running one can remove it
  function claudeLoginNotice(s) {
    if (!s.claude_login?.stored) return ''
    return `<p class="panel-sub claude-login"><span class="warn">⚠ A long-lived Claude login is stored in this sandbox.</span> Everything that runs in it can read it. If someone else may have had access, also sign out that login in the claude.ai account settings. ${
      s.status === 'running' ? '<button class="link" data-act="remove-claude-login">Remove…</button>' : 'Start the sandbox to remove it.'}</p>`
  }

  /** What its template brings is not there yet: its create did not wait for it */
  function stackLine(s, ctx) {
    const k = s.starter_stack
    if (!k) return ''
    if (k.error) return `<p class="error panel-error">What the template ${esc(s.template)} brings did not start: ${esc(k.error)}<br>It is tried again when the sandbox starts next: put it to sleep, then wake it.</p>`
    if (s.status !== 'running') return `<p class="panel-sub">What the template ${esc(s.template)} brings is not there yet: it goes on when the sandbox wakes.</p>`
    return `<p class="panel-sub" role="status">⏳ The sandbox is ready. What the template ${esc(s.template)} brings is still being downloaded and unpacked, which can take a few minutes: ${stopwatch(k.began ?? Date.parse(k.since), ctx.now)}</p>`
  }

  function header(s, ctx) {
    const st = s.status
    // Simple: only Sleep or Wake (no Terminal, no Logs)
    const lock = s.locked
      ? (s.locked.role === 'admin' && !ctx.isAdmin ? '' : `<button${sealed(s) ? ' class="primary"' : ''} data-act="unlock">Unlock</button>`)
      : st === 'starting' || st === 'creating' ? '' : '<button data-act="lock">Lock…</button>'
    const buttons = sealed(s) ? '' : ctx.simple ? (st === 'running' ? '<button data-act="stop">Sleep</button>' : st === 'starting' ? '' : '<button class="primary" data-act="start">Wake</button>')
      : st === 'running' ? '<button class="primary" data-act="terminal">Terminal</button><button data-act="logs">Logs</button><button data-act="stop">Sleep</button>'
      : st === 'deep_sleep' ? '<button class="primary" data-act="start">Wake</button>'
      : st === 'starting' ? ''
      : '<button class="primary" data-act="start">Wake</button><button data-act="logs">Logs</button>'
    const reset = '<button class="link" data-act="keep-awake" title="Start the countdown over, as a visit would">Reset</button>'
    const line = sealed(s) ? '' : st === 'running'
      ? (s.idle_timeout === 'off' ? 'Never sleeps' : `${s.stops_at ? `Sleeps in ${countdown(s.stops_at, ctx.now)}` : s.going_to_sleep ? 'Going to sleep…' : 'The idle countdown has not started yet'} · ${reset}`)
      : st === 'deep_sleep' ? 'In deep sleep · opening an app or Wake rebuilds it'
      // Asleep: only what matters now; when it last ran and when deep sleep comes are on the Details tab
      : st === 'exited' || st === 'created'
        ? (s.start_error ? '' : 'Asleep · opening an app wakes it')
        : ''
    return `<div class="panel-head">${title(s.name, ctx, s.title)}<span class="status ${esc(statusClass(s))}">${esc(s.start_error ? 'failed to start' : statusLabel(st))}</span>${lockMark(s)}
      <div class="actions head-actions">${buttons}${lock}</div></div>
      ${line ? `<p class="panel-sub">${line}</p>` : ''}
      ${s.locked ? `<p class="panel-sub">${lockLine(s)}</p>` : ''}
      ${stackLine(s, ctx)}
      ${claudeLoginNotice(s)}
      ${s.start_error ? `<p class="error panel-error">${esc(s.start_error)}</p>` : ''}
      ${s.not_moved ? `<p class="error panel-error">${esc(s.not_moved)}</p>` : ''}`
  }

  const AGENT_BUTTON = '<div class="actions agent-actions"><button class="primary" data-act="export">Let your agent deploy…</button></div>'
  const STALE_APPS = 'Could not see its apps just now (the server is busy)'
  const STARTING_APPS = 'Starting: its apps show up in a moment'
  const STARTING_DOCKER = 'Docker is starting in the sandbox: its apps show up in a moment'

  /** Beside the status in the list: it could not be made anew for this version */
  const movedMark = s => s.not_moved ? ` <span class="warn" title="${esc(s.not_moved)}">⚠</span><span class="sr-only">${esc(s.not_moved)}</span>` : ''

  function appsTab(s, ctx) {
    const extras = s.extras || {}
    const rows = appRows(s)
    // A VM sandbox's apps are the ports its owner declares: the Ports editor (filled by the console) below its links
    const declared = ctx.apps === 'declared'
    const ports = declared ? '<h3>Ports</h3><div data-ports><p class="muted">Loading…</p></div>' : ''
    // Let your agent deploy: here in both views, for the owner (the new token is theirs); not to a VM (no Docker)
    const agent = (s.owner || 'admin') === ctx.me && ctx.docker !== false ? AGENT_BUTTON : ''
    // Running, but the sandbox did not answer just now (a busy server): the apps it last had. Just started
    // (s.starting, the first 90 s): an hourglass, not a warning, as its tunnel and apps are still on their way
    const stale = !s.apps_stale ? ''
      : s.starting ? `<p class="muted starting">⏳ ${ctx.docker === false ? STARTING_APPS : STARTING_DOCKER}${rows.length ? ': these are the apps it had last time.' : '.'}</p>`
      : `<p class="not-answering">⚠ ${STALE_APPS}${rows.length ? ': these are the apps it had last time.' : '.'}</p>`
    if (!rows.length) return (stale || (declared ? '<p class="muted">No apps yet — declare the port an app listens on below to get a link.</p>'
      : '<p class="muted">No apps yet — publish a port on all interfaces (e.g. 8080:8080) to get a link.</p>')) + ports + agent
    const mark = a => a === true ? ' <span class="ok" title="answering">✓</span><span class="sr-only">answering</span>'
      : a === false && (s.starting || (s.starter_stack && !s.starter_stack.error)) ? ' <span class="muted" title="starting">⏳</span><span class="sr-only">starting</span>'
      : a === false ? ' <span class="warn" title="not answering">⚠</span><span class="sr-only">not answering</span>' : ''
    const hub = s.hub || { published: [], unlinked: [] }
    const onHub = r => r.url && hub.published.includes(r.url)
      ? ` ${hub.url ? `<a class="tag" href="${esc(hub.url)}" target="_blank" rel="noopener">On the Hub</a>` : '<span class="tag">On the Hub</span>'}` : ''
    // Who may open it (p9m.access): no tag for public
    const ACCESS_TAG = { owner: 'Owner only', domain: 'Your domain', certificate: 'Certificate' }
    // The names the admin granted (no prefix) it also answers at
    const alsoLinks = r => (r.also || []).map(h => ` <a class="muted" href="${esc(`${ctx.protocol}//${h}`)}" target="_blank" rel="noopener">also at ${esc(h)} ↗</a>`).join('')
    // Invited: how many entries its p9m.allow has, the entries in the title; the Hub off: owner only, as it works
    const accessTag = r => r.access === 'invited' && r.invited_needs_hub
      ? ' <span class="tag" title="p9m.access: invited, but the Hub is off (HUB_ENABLED): only the owner and the admin get in">Owner only</span>'
      : r.access === 'invited'
      ? ` <span class="tag" title="p9m.allow: ${r.allow && r.allow.length ? esc(r.allow.join(', ')) : '(nobody; owner and admin only)'}">Invited: ${(r.allow || []).length}</span>`
      : ACCESS_TAG[r.access] ? ` <span class="tag" title="p9m.access: ${esc(r.access)}">${ACCESS_TAG[r.access]}</span>` : ''
    const body = rows.map(r => `<tr>
      <td>${esc(r.service)}</td>
      <td>${r.url ? `<a href="${esc(appHref(`${ctx.protocol}//${r.url}`, ctx))}" target="_blank" rel="noopener" title="${esc(r.url)}">open ↗</a>${mark(r.answers)}${accessTag(r)}${onHub(r)}${alsoLinks(r)}` : '<span class="muted">—</span>'}</td>
      ${ctx.simple ? '' : `<td>${r.tcp ? `<span class="tcp">${esc(r.tcp.address)}</span> ${copyButton(r.tcp.address)}` : ''}</td>
      <td>${r.tcp ? `<button class="link" data-connect="${esc(r.tcp.address)}" data-port="${esc(r.tcp.port ?? '')}" data-user="${esc(r.tcp.user ?? '')}"${extras.demo_password ? ` data-demo-password="${esc(extras.demo_password)}"` : ''}>Connect…</button>` : ''}</td>`}
    </tr>`)
    const down = s.starting ? [] : rows.filter(r => r.answers === false).map(r => r.service)
    const tip = !down.length ? ''
      : declared ? `<p class="not-answering">⚠ ${down.map(esc).join(', ')} ${down.length === 1 ? 'is' : 'are'} not answering — is the app running and listening on its port in the machine?</p>`
      : down.length === 1 ? `<p class="not-answering">⚠ ${esc(down[0])} is not answering — does it listen on 0.0.0.0 (not 127.0.0.1) inside its container?</p>`
      : `<p class="not-answering">⚠ ${down.map(esc).join(', ')} are not answering — do they listen on 0.0.0.0 (not 127.0.0.1) inside their containers?</p>`
    const asleep = s.status !== 'running' && !s.locked && rows.some(r => r.url) ? '<p class="muted">opening one wakes the sandbox</p>' : ''
    return stale + table(ctx.simple ? ['App', 'Web'] : ['App', 'Web', 'TCP', ''], body, 'apps-table') + tip + asleep + ports + agent
  }

  // ---------- a VM sandbox's declared ports (GET/PUT /sandboxes/:name/ports) ----------
  const PORT_ACCESS = [['', 'Default'], ['public', 'Public'], ['certificate', 'Certificate'], ['domain', 'Your domain'], ['invited', 'Invited'], ['owner', 'Owner only']]
  const TCP_WARNING = 'A TCP address is reachable without signing in.'
  const option = (value, label, on) => `<option value="${esc(value)}"${on ? ' selected' : ''}>${esc(label)}</option>`
  /** One port's row; allow as a list (from the server) or the text typed (a draft). */
  function portRow(p = {}) {
    const allow = Array.isArray(p.allow) ? p.allow.join(', ') : p.allow ?? ''
    const tcp = p.type === 'tcp'
    return `<tr data-ports-row>
      <td><input name="port" type="number" min="1" max="64999" value="${esc(p.port ?? '')}" aria-label="Port" placeholder="8080"></td>
      <td><input name="name" value="${esc(p.name ?? '')}" aria-label="Name" placeholder="web"></td>
      <td><select name="type" aria-label="Type">${option('http', 'http', !tcp)}${option('tcp', 'tcp', tcp)}</select>
        <p class="warn" data-ports-tcp-warning${tcp ? '' : ' hidden'}>${TCP_WARNING}</p></td>
      <td><select name="access" aria-label="Who may open it">${PORT_ACCESS.map(([v, l]) => option(v, l, (p.access ?? '') === v)).join('')}</select>
        <input name="allow" value="${esc(allow)}" aria-label="Invited" placeholder="a@b.c, @example.com"${p.access === 'invited' ? '' : ' hidden'}></td>
      <td><button type="button" class="link danger-link" data-ports-remove>Remove</button></td></tr>`
  }
  /** The Ports editor: a row a port (one blank row for none), Add, Save. */
  function portsEditor(ports, ctx) {
    const rows = (ports.length ? ports : [{}]).map(portRow)
    return `<form class="ports-form" data-ports-form>${table(['Port', 'Name', 'Type', 'Access', ''], rows, 'ports-table')}
      <div class="actions"><button type="button" data-ports-add>Add port</button> <button class="primary" data-ports-save>Save</button></div>
      <p class="error" data-ports-error hidden></p><p class="muted" data-ports-status hidden></p>
      <p class="muted">The port an app listens on in the machine (127.0.0.1 is enough) and the name of its address. http: a web address, for who Access says; tcp: a TCP address too.</p></form>`
  }
  /** The editor's rows (each field's text) as the ports Save sends: blank rows left out, allow only for invited. */
  function portsFromForm(rows) {
    return rows.filter(r => String(r.port ?? '').trim() || String(r.name ?? '').trim()).map(r => {
      const allow = String(r.allow ?? '').split(',').map(a => a.trim()).filter(Boolean)
      return { port: Number(String(r.port).trim()), name: String(r.name ?? '').trim(), type: r.type === 'tcp' ? 'tcp' : 'http',
        ...(r.access ? { access: r.access } : {}), ...(r.access === 'invited' && allow.length ? { allow } : {}) }
    })
  }

  /** Whether the editor's rows would save what was loaded: nothing is lost with them (an empty row is nothing). */
  const portsUnchanged = (rows, loaded) => JSON.stringify(portsFromForm(rows)) === JSON.stringify(portsFromForm(loaded.map(p => ({ ...p, allow: (p.allow || []).join(',') }))))

  function accessTab(s, ctx) {
    const extras = s.extras || {}
    const parts = []
    if (s.ssh) {
      const key = s.ssh.generated_key
        ? `<a class="link" href="/sandboxes/${encodeURIComponent(s.name)}/ssh-key" download>Download key</a>`
        : '<button class="link" data-act="ssh-key">Create key</button>'
      const own = s.ssh.keys || s.ssh.generated_key ? '' : ' <span class="muted">or <a href="/settings/ssh-keys">add your own</a></span>'
      parts.push(table(['SSH', ''], [
        kv('Address', `<span class="tcp">${esc(s.ssh.address)}</span> ${copyButton(s.ssh.address)}`),
        kv('Login', `root · <button class="link" data-connect="${esc(s.ssh.address)}" data-port="22" data-user="root"${s.ssh.generated_key ? ` data-key-file="${esc(ctx.shortName(s.name))}.key"` : ''}>Connect…</button> · ${key}${own}`),
      ]))
    }
    // The password stays reachable when Portainer is private (published on 127.0.0.1): only its link goes
    const portainerLink = portainerShown(s, extras)
    if (portainerLink || extras.portainer_password) {
      parts.push(table(['Portainer', ''], [
        ...(portainerLink ? [kv('Address', `<a href="${esc(appHref(extras.portainer_url, ctx))}" target="_blank" rel="noopener">${esc(new URL(extras.portainer_url).host)} ↗</a>`)] : []),
        ...(extras.portainer_password ? [kv('Password', secret(extras.portainer_password))] : []),
      ]))
    }
    if (extras.demo_password) parts.push(table(['Demo', ''], [kv('Password', secret(extras.demo_password))]))
    // Docker from outside (TLS passed through to the sandbox's dockerd) and the export for coding agents
    const da = s.docker_access
    if (da) {
      const daAt = `${da.host}:${da.port || 443}`
      const owner = (s.owner || 'admin') === ctx.me
      const state = da.certificate
        ? `ready, with <a href="https://csakaszamok.github.io/p9m/latest/agents/#docker-with-a-client-certificate" target="_blank" rel="noopener">your client certificate</a>`
        : da.state === 'ready'
          ? `ready${owner ? ' · <button class="link" data-act="rotate-docker-keys">Rotate Docker keys…</button>' : ''}`
          : `needs new certificates${owner || ctx.isAdmin ? ' · <button class="link" data-act="enable-docker">Enable</button> <span class="muted">(restarts the sandbox, ~30 s)</span>' : ''}`
      parts.push(table(['Docker & registry', ''], [
        kv('Address', `<span class="tcp">${esc(daAt)}</span> ${copyButton(daAt)}`),
        kv('State', state),
        // Asleep: docker gets only EOF until the sandbox is woken
        ...(da.hint ? [kv('', `<span class="muted">${esc(da.hint)}</span>`)] : []),
      ]))
    }
    if ((s.owner || 'admin') === ctx.me) parts.push(table(['API', ''], [kv('Token', '<button data-act="token">Token for this sandbox…</button>')]))
    // What a coding agent needs, for the owner (the new token is theirs), whatever the Docker access state
    if ((s.owner || 'admin') === ctx.me && ctx.docker !== false) parts.unshift(AGENT_BUTTON)
    return parts.length ? parts.join('') : '<p class="muted">Nothing to connect to here.</p>'
  }

  function resourcesTable(s) {
    const notes = s.disk ? diskNotes(s.disk) : ''
    if (!s.limits) return s.disk ? table(['', 'Now', 'Limit'], [diskRow(s.disk)]) + notes : '<p class="muted">no limit</p>'
    const live = s.status === 'running' && s.usage
    return table(['', 'Now', 'Limit'], [
      `<tr><td>CPU</td><td>${live ? `${meter(s.usage.cpu, s.limits.cpus)}${s.usage.cpu.toFixed(2)}` : '<span class="muted">—</span>'}</td><td>${s.limits.cpus} CPUs</td></tr>`,
      `<tr><td>Memory</td><td>${live ? `${meter(s.usage.memory, s.limits.memory)}${fmtBytes(s.usage.memory)}` : '<span class="muted">—</span>'}</td><td>${fmtBytes(s.limits.memory)}</td></tr>`,
      ...(s.disk ? [diskRow(s.disk)] : []),
    ]) + notes
  }

  /** After an unmount: one that was asleep and has no containers since (the answer's deep_sleep, not_moved); '' for none */
  function nowInDeepSleep(done) {
    if (!done?.deep_sleep) return ''
    return `The sandbox is in deep sleep now: its containers are gone, its data is there.${done.not_moved ? ` ${done.not_moved}` : ''}`
  }

  /** After an unmount: the others that went with it (the answer's also_removed); '' for none */
  function alsoUnmounted(gone) {
    if (!gone || !gone.length) return ''
    const [they, them] = gone.length === 1 ? ['it is', 'it'] : ['they are', 'them']
    return `Unmounted too, since ${they} no longer allowed (Purgatorium's or Docker's own files are in ${them}): ${gone.map(m => `${m.host} on ${m.target}`).join(', ')}.`
  }

  /**
   * Host folders mounted into the sandbox (HOST_MOUNT_ROOTS): the admin adds and removes them (s.host_mount_roots
   * set: the feature is on), the owner sees them, read-only, when there are any.
   */
  function mountsSection(s, ctx) {
    const mounts = s.mounts || [], roots = s.host_mount_roots || []
    const editor = ctx.isAdmin && roots.length > 0
    if (!mounts.length && !editor) return ''
    const rows = mounts.map(m => `<tr><td><code>${esc(m.host)}</code></td><td><code>${esc(m.target)}</code></td><td>${m.readonly ? 'read-only' : 'read-write'}</td>${ctx.isAdmin ? `<td><button class="link danger-link" data-mount-remove="${esc(m.target)}">Remove</button></td>` : ''}</tr>`)
    const list = mounts.length ? table(ctx.isAdmin ? ['Host folder', 'In the sandbox', '', ''] : ['Host folder', 'In the sandbox', ''], rows) : '<p class="muted">None yet.</p>'
    const form = editor ? `<form class="mount-form" data-mount-form>
        <input name="host" placeholder="${esc(roots[0])}/…" aria-label="Host folder" required>
        <input name="target" placeholder="/mnt/&lt;folder name&gt;" aria-label="Path in the sandbox">
        <label><input type="checkbox" name="readonly"> read-only</label>
        <button>Mount…</button></form>
      <p class="muted">Under ${roots.map(r => `<code>${esc(r)}</code>`).join(', ')}. Whoever owns the sandbox gets the folder (as root). Adding or removing one restarts the sandbox.</p>` : ''
    return `<div class="mounts"><h3>Host folders</h3>${list}${form}</div>`
  }

  /** App names without the sandbox prefix (the admin grants them; the owner sees them, read-only, when there are any) */
  function appNamesSection(s, ctx) {
    const names = s.app_names || []
    if (!names.length && !ctx.isAdmin) return ''
    const list = names.length ? `<p>${names.map(n => `<code>${esc(n)}</code>`).join(', ')}</p>` : '<p class="muted">None.</p>'
    const form = ctx.isAdmin ? `<form class="app-names-form" data-app-names-form>
        <input name="names" value="${esc(names.join(', '))}" placeholder="shop, shop-*" aria-label="App names">
        <button>Save</button></form>
      <p class="muted">An app whose <code>p9m.subdomain</code> one of these covers also answers at that name, without the sandbox prefix; its prefixed address stays.</p>` : ''
    return `<div class="app-names"><h3>App names</h3>${ctx.isAdmin ? '' : list}${form}</div>`
  }

  function diskNotes(d) {
    const advice = diskAdvice(d), waits = diskWaits(d)
    return (advice ? `<p class="${diskLevel(d) === 2 ? 'disk-full' : 'warn'}">⚠ ${esc(advice).replace('docker system prune', '<code>$&</code>')}</p>` : '') + (waits ? `<p class="muted">${esc(waits)}</p>` : '')
  }

  // The kernel's count is of now. Else it is measured from outside now and then while running (once after it stops), a
  // large one only every few hours, so its age stands beside it
  function diskRow(d) {
    const now = d.used === null ? '<span class="muted">not measured yet</span>'
      : `${meter(d.used, d.limit)}${diskMarked(d) ? '⚠ ' : ''}${fmtBytes(d.used)}${d.measured_at && !d.hard ? ` <span class="muted">(measured ${relativeAge(new Date(d.measured_at))})</span>` : ''}`
    const title = [d.hard ? `${d.hard.files.toLocaleString('en')} of ${d.hard.files_held.toLocaleString('en')} files` : d.measured_at ? `measured ${new Date(d.measured_at).toLocaleString()}` : '', diskBreakdown(d)].filter(Boolean).join('\n')
    const when = title ? ` title="${esc(title)}"` : ''
    return `<tr><td>Disk</td><td${when}>${now}</td><td>${fmtBytes(d.limit)}</td></tr>`
  }

  // What the owner may want to fix: published apps the Hub cannot show as asked
  function warnings(s) {
    const hub = s.hub || {}
    const lines = [
      ...(hub.unlinked || []).map(n => `${esc(n)}: published, but has no web address (publish a port on all interfaces)`),
      ...(hub.bad_image || []).map(n => `${esc(n)}: p9m.image is ignored: use a path inside the app, e.g. /shot.png`),
      ...(s.apps || []).filter(a => a.access_invalid).map(a => `${esc(a.service)}: p9m.access is not public, certificate, domain, invited or owner; only the owner can open it`),
      ...(s.apps || []).filter(a => a.allow_invalid).map(a => `${esc(a.service)}: p9m.allow is not valid; only the owner and the admin get in`),
      ...(s.apps || []).filter(a => a.allow_ignored).map(a => `${esc(a.service)}: p9m.allow is ignored: p9m.access is not invited`),
      ...(s.app_names_inactive || []).map(g => `${esc(g.name)}: not active: ${esc(g.reason)}`),
      ...(s.apps || []).filter(a => a.invited_needs_hub).map(a => `${esc(a.service)}: p9m.access: invited needs the Hub (HUB_ENABLED); only the owner and the admin get in`),
      ...(hub.owner_only || []).map(n => `${esc(n)}: published, but not open to the Hub's visitors: set p9m.access: domain`),
    ]
    return lines.length ? `<div class="warnings"><h3>Warnings</h3><ul>${lines.map(l => `<li>⚠ ${l}</li>`).join('')}</ul></div>` : ''
  }

  function settingsTab(s, ctx) {
    const created = parseCreated(s.created_at)
    const when = created ? `${esc(new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(created))} <span class="muted">(${relativeAge(created, ctx.now)})</span>` : esc(s.created_at || '—')
    const sleep = `${s.idle_timeout === 'off' ? 'never sleeps' : `after ${esc(s.idle_timeout || '—')} idle`} · ${s.deep_sleep_after === 'off' ? 'no deep sleep' : `deep sleep ${esc(s.deep_sleep_after || '—')} after`} <button class="link" data-act="sleep">Change…</button>`
    return table(null, [
      kv('Title', `${s.title ? `<bdi>${esc(s.title)}</bdi>` : '<span class="muted">none</span>'} <button class="link" data-act="title">${s.title ? 'Change' : 'Add'}…</button>`),
      kv('Name', `<code>${esc(ctx.shortName(s.name))}</code>`),
      ...(ctx.isAdmin && !ctx.simple ? [kv('Owner', esc(s.owner === 'admin' ? 'admin API' : s.owner))] : []),
      ...(ctx.simple ? [] : [kv('Runtime · Template', `${esc([s.runtime, s.template].filter(Boolean).join(' · ') || '—')}${s.compose === 'edited' ? ' <span class="muted">(edited)</span>' : ''}`)]),
      kv('Created', when),
      ...(Number.isFinite(s.created_in_ms) ? [kv('Created in', duration(s.created_in_ms))] : []),
      // When it last ran (~ when only estimated), the exact time on hover
      kv('Last ran', s.status === 'running' ? 'now (running)'
        : s.last_running_at ? `<span title="${esc(new Date(s.last_running_at).toLocaleString())}">${s.last_running_estimated ? '~' : ''}${esc(ago(s.last_running_at, ctx.now))}</span>`
        : '<span class="muted">unknown</span>'),
      ...(s.last_prune ? [kv('Last cleaned when it stopped:', `${esc(s.last_prune.line.replace(/^\[p9m-prune\] ?/, ''))} <span class="muted" title="${esc(new Date(s.last_prune.at).toLocaleString())}">(${esc(ago(s.last_prune.at, ctx.now))})</span>`)] : []),
      ...(s.prune_total ? [kv('Freed by cleaning in total:', `${s.prune_total.bytes ? fmtFreed(s.prune_total.bytes) : 'nothing yet'} <span class="muted" title="${esc(new Date(s.prune_total.since).toLocaleString())}">(since ${esc(new Date(s.prune_total.since).toLocaleDateString())})</span>`)] : []),
      ...((s.status === 'exited' || s.status === 'created') && s.deep_sleep_after !== 'off' && s.deep_sleep_at
        ? [kv('Deep sleep', `in ${countdown(s.deep_sleep_at, ctx.now)}`)] : []),
      kv('Sleep', sleep),
      ...(ctx.simple ? [] : [kv('Compose', '<button class="link" data-act="compose">Starter stack…</button>')]),
    ]) + warnings(s)
      // Simple has no Resources tab: the host folders shown here, read-only
      + appNamesSection(s, ctx)
      + (ctx.simple ? mountsSection(s, { ...ctx, isAdmin: false }) : '')
      // Only while backups are on on the server: GET /sandboxes/:name/backups fills it (backupsSection)
      + (s.backup ? '<div class="backups-section" data-backups><h3>Backups</h3><p class="muted">Loading…</p></div>' : '')
      // The admin's: its latest audit events, filled by ui/app.js through ui/audit.js (as text, never as HTML)
      + (ctx.isAdmin ? '<div class="audit-activity" data-activity><h3>Activity</h3><p class="muted">Loading…</p></div>' : '')
      + `<div class="danger-zone"><h3>Danger zone</h3><div class="actions">${s.status !== 'deep_sleep' ? '<button data-act="deep-sleep">Deep sleep now</button>' : ''}<button class="danger" data-act="delete">Archive…</button></div></div>`
  }

  // ---------- backups (GET /sandboxes/:name/backups): the same states and buttons as the owners' Backups page ----------
  // Its words come from the server (services/backup/words.ts, the owners' page's), times as ISO: shown here in the browser's time zone.
  // The forms' texts are the page's; a test holds them together
  const BACKUP_TEXT = {
    turnOn: 'At this time the sandbox stops, usually for a minute or two. What was only in memory is lost, and a container without a restart policy does not start again by itself. Its data goes, encrypted, to the storage the administrator set up.',
    kept: 'The backups it has are kept.',
    asNew: 'It is left stopped. Once it is started, its apps may write to the same outside database, or send the same mail.',
  }
  const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g
  const localTime = iso => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  /** Escaped text, its times in the browser's time zone */
  const localTimes = text => esc(text).replace(ISO_TIME, iso => `<time datetime="${iso}">${esc(localTime(iso))}</time>`)
  const when = iso => iso ? localTimes(iso) : '<span class="muted">—</span>'
  /** The server's words: a warning in them (⚠) on its own line */
  function worded(text) {
    const [first, ...warnings] = String(text ?? '').split(/ ?⚠ /)
    return localTimes(first) + warnings.map(w => `<p class="bk-warn">⚠ ${localTimes(w)}</p>`).join('')
  }
  /** A backup's data, and what it added to the storage; none from a restic before 0.17 */
  const bkSize = b => b.size == null ? '' : ` <span class="muted bk-size">${fmtBytes(b.size)}${b.added == null ? '' : `, ${fmtBytes(b.added)} new`}</span>`
  const bkRow = (key, value, action = '') => `<div class="bk-row"><span class="bk-key">${key}</span><div class="bk-value">${value}</div>${action}</div>`
  const BK_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

  /** The form's schedule as a cron, as the page's form makes it (routes/backups/POST.ts), or what is wrong */
  function backupCron(f) {
    if (f.when === 'cron') return { cron: String(f.cron ?? '').trim().replace(/\s+/g, ' ') }
    const at = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(f.time || '')
    if (!at) return { error: 'Give a time, like 03:00' }
    if (f.when === 'weekly' && !/^[0-6]$/.test(f.day)) return { error: 'Choose a day' }
    return { cron: `${Number(at[2])} ${Number(at[1])} * * ${f.when === 'weekly' ? f.day : '*'}` }
  }

  function backupOnForm(d, ctx) {
    const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7])$/.exec(d.schedule ? d.schedule.cron : '0 3 * * *')
    const at = m && Number(m[1]) <= 59 && Number(m[2]) <= 23 ? { time: `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`, day: m[3] === '*' ? null : Number(m[3]) % 7 } : null
    const cron = at ? '' : d.schedule.cron
    const chosen = cron ? 'cron' : at.day !== null ? 'weekly' : 'daily'
    const choice = (value, label) => `<label class="check"><input type="radio" name="when" value="${value}"${value === chosen ? ' checked' : ''}> ${label}</label>`
    return `<form data-backup-on>
      <div class="bk-choices">${choice('daily', 'Every day')}${choice('weekly', 'Every week')}${choice('cron', 'Cron')}</div>
      <div class="bk-fields">
        <label class="bk-weekly">Day<select name="day">${[1, 2, 3, 4, 5, 6, 0].map(n => `<option value="${n}"${n === (at && at.day !== null ? at.day : 1) ? ' selected' : ''}>${BK_DAYS[n]}</option>`).join('')}</select></label>
        <label class="bk-time">Time<input type="time" name="time" value="${at ? at.time : '03:00'}"></label>
        <label class="bk-cron">Cron <small class="muted">minute hour day month weekday</small><input name="cron" value="${esc(cron)}" maxlength="100" placeholder="0 3 * * *" autocomplete="off" spellcheck="false"></label>
      </div>
      <p class="muted">Time zone: ${esc(ctx.zone || 'UTC')}</p>
      ${d.enabled ? '' : `<p>${BACKUP_TEXT.turnOn}</p>`}
      <button class="primary">${d.enabled ? 'Save' : 'Turn on'}</button></form>`
  }

  function backupRestoreForms(b, d, ctx) {
    const short = esc(ctx.shortName(ctx.name)), id = esc(b.id)
    const asNew = d.can.restore_as_new ? `<h3>As a new sandbox</h3><form data-backup-restore="${id}" data-how="new">
      <p class="muted">${BACKUP_TEXT.asNew}</p>
      <button class="primary">Restore as a new sandbox</button></form>` : ''
    const inPlace = d.can.restore_in_place ? `<details><summary>In place</summary><form data-backup-restore="${id}" data-how="in_place">
      <p>The sandbox goes back to ${when(b.at)}. ${d.restore_failed ? 'What the failed restore left in it is not backed up.' : 'What it holds now is backed up first, and that is kept for seven days.'}</p>
      <label>Type <code>${short}</code> to confirm<input name="confirm" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      <button class="danger">Restore in place</button></form></details>` : ''
    return asNew || inPlace ? `<details class="bk-more"><summary>Restore…</summary><div class="bk-form">${asNew}${inPlace}</div></details>` : ''
  }

  /** The Details tab's Backups. d: GET /sandboxes/:name/backups; ctx.name: the sandbox, ctx.zone: the browser's time zone */
  function backupsSection(d, ctx) {
    const can = d.can || {}, on = d.enabled === true
    const forms = (can.enable ? backupOnForm(d, ctx) : '') + (can.disable ? `<form data-backup-off><p class="muted">${BACKUP_TEXT.kept}</p><button>Turn off</button></form>` : '')
    const more = forms ? `<details class="bk-more"><summary>${can.enable ? (on ? 'Change…' : 'Turn on…') : 'Turn off…'}</summary><div class="bk-form">${forms}</div></details>`
      // Another's: only its owner turns them on (the admin may turn them off)
      : !on && ctx.isAdmin && !d.doing && !(d.warnings || []).length && !d.problem ? '<span class="muted">Only its owner can turn them on.</span>' : ''
    // An estimate: data its backups share with others counts where it was uploaded first
    const stored = d.stored == null ? '' : `<span class="muted">about ${fmtBytes(d.stored)} in storage</span>`
    const head = `<div class="bk-head"><span class="bk-state${on ? ' on' : ''}">${on ? 'On' : 'Off'}</span>${on && d.schedule ? `<span>${esc(d.schedule.text)} <span class="muted">${esc(d.schedule.time_zone)}</span></span>` : ''}${stored}${more}</div>`
    const doingLine = t => `<p><span class="status starting">${esc(t)}</span></p>`
    const lines = [
      ...(d.doing ? [doingLine(d.doing)] : []),
      ...(d.being_made || []).map(doingLine),
      ...(d.warnings || []).map(w => `<p class="bk-warn">⚠ ${localTimes(w)}</p>`),
      // Its backup.json is damaged: nothing else is known. A failed or missed backup is on its Last line instead
      ...(d.problem && !(d.warnings || []).length && !d.schedule ? [`<p class="bk-warn">⚠ ${localTimes(d.problem)}</p>`] : []),
      ...(d.notes || []).map(n => `<p class="muted">${esc(n)}</p>`),
    ]
    if (d.schedule) {
      lines.push(bkRow('Last', d.last ? worded(d.last.text) : 'None yet', can.back_up_now ? '<button data-backup-now>Back up now</button>' : ''))
      const entries = (d.backups || []).map(b => `<li class="bk-entry"><span>${when(b.at)}${bkSize(b)}${b.note ? ` <span class="muted">${localTimes(b.note)}</span>` : ''}</span>${backupRestoreForms(b, d, ctx)}</li>`)
      if (entries.length) lines.push(bkRow('Backups', `<ul${moreList('panel backups', 'backups')}>${entries.join('')}</ul>`))
      if (d.last_restore) lines.push(bkRow('Restore', worded(d.last_restore.text)))
    }
    return `<h3>Backups</h3><div class="bk-box">${head}${lines.join('')}<p data-backup-note role="status" hidden></p></div>`
  }

  /** The sandbox list: ⚠ after the status when its backups have a problem */
  function backupMark(s) {
    const problem = s.backup && s.backup.problem
    if (!problem) return ''
    const text = `Backup: ${String(problem).replace(ISO_TIME, localTime)}`
    return ` <span class="warn" title="${esc(text)}">⚠</span><span class="sr-only">${esc(text)}</span>`
  }

  /** The admin's Overview: every sandbox's backups, the deleted ones whose backups are kept, the upkeep. b: the summary's backups */
  function backupsOverview(b, list, ctx) {
    const name = n => esc(ctx.shortName ? ctx.shortName(n) : n)
    const owner = o => esc((o || 'admin') === 'admin' ? 'admin API' : o)
    const u = b.upkeep
    const upkeep = !u ? '<p class="muted">No upkeep yet: it runs weekly, after the first backup.</p>'
      : u.result === 'failed' ? `<p class="bk-warn">⚠ The upkeep failed, ${when(u.at)}${u.message ? `: ${localTimes(u.message)}` : ''}</p>`
      : `<p class="muted">The last upkeep went well, ${when(u.at)}.</p>`
    // Measured after each upkeep: the overview never runs restic
    const storage = b.storage ? `<p>Storage: ${fmtBytes(b.storage.size)} <span class="muted">(measured ${when(b.storage.measured_at)})</span></p>` : ''
    const sorts = ctx.sorts || {}
    const plain = n => ctx.shortName ? ctx.shortName(n) : n
    const cols = [
      { label: 'Sandbox', value: s => plain(s.name) }, { label: 'Owner', value: s => ownerName(s.owner) },
      { label: 'Backups', value: s => s.backup && s.backup.enabled ? 0 : 1 },
      { label: 'Last success', desc: true, value: s => timeValue(s.backup && s.backup.last_success) }, { label: '' },
    ]
    const deletedCols = [
      { label: 'Sandbox', value: d => plain(d.name) }, { label: 'Owner', value: d => ownerName(d.owner) },
      { label: 'Deleted', desc: true, value: d => timeValue(d.deleted_at) }, { label: 'Kept until', value: d => timeValue(d.kept_until) },
      { label: 'Backups', desc: true, value: d => Number(d.backups) }, { label: '' },
    ]
    const rows = sortRows(list, cols, sorts['ov-backups']).map(s => {
      const k = s.backup || {}
      return `<tr${keepRow(k.problem)}><td>${name(s.name)}</td><td>${owner(s.owner)}</td>${k.enabled ? '<td>On</td>' : '<td class="muted">Off</td>'}<td${k.last_success ? '' : ' class="muted"'}>${k.last_success ? when(k.last_success) : '—'}</td><td${k.problem ? ' class="warn"' : k.note ? ' class="muted"' : ''}>${k.problem ? `⚠ ${localTimes(k.problem)}` : k.note ? esc(k.note) : ''}</td></tr>`
    }).join('')
    // The admin's own are restored on the Backups page (/backups), which the admin's session reaches too; another's by its owner
    const deleted = sortRows(b.deleted || [], deletedCols, sorts['ov-deleted']).map(d => `<tr><td>${name(d.name)}</td><td>${owner(d.owner)}</td><td>${when(d.deleted_at)}</td><td>${when(d.kept_until)}</td><td>${Number(d.backups)}</td><td>${(d.owner || 'admin') === 'admin' ? '<a href="/backups">Restore…</a>' : ''}</td></tr>`).join('')
    return `<section class="ov-box ov-backups" id="ov-backups"><h2>Backups</h2>${storage}${upkeep}${b.problem ? `<p class="bk-warn">⚠ ${esc(b.problem)}</p>` : ''}
      <div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-backups', cols, sorts['ov-backups'])}</thead><tbody${moreList('ov-backups', 'sandboxes')}>${rows}</tbody></table></div>
      ${deleted ? `<h2 class="ov-gap">Deleted, backups kept</h2><div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-deleted', deletedCols, sorts['ov-deleted'])}</thead><tbody${moreList('ov-deleted', 'deleted sandboxes')}>${deleted}</tbody></table></div>` : ''}
      <p class="ov-note">Deleted sandboxes are restored on their owners' Backups page; the admin's own on <a href="/backups">yours</a>.</p></section>`
  }

  /** Above its images: how much of what it may have in the registry they take, and what to do when nothing more can be pushed */
  function registryUse(u) {
    if (!u) return ''
    const share = shareOf(u.used, u.limit)
    const level = u.full || share >= 95 ? 'disk-full' : share >= 80 ? 'warn' : ''
    const loose = u.loose >= 1024 ** 2 ? `, and ${fmtBytes(u.loose)} of deleted, replaced or unfinished ones are there until the weekly cleaning` : ''
    const full = u.full === 'images' ? 'Nothing more can be pushed: delete versions that are not needed, then push again.'
      : u.full ? 'Nothing more can be pushed until the weekly cleaning: there is too much of deleted, replaced or unfinished images.' : ''
    return `<p class="muted">Images: <span${level ? ` class="${level}"` : ''}>${fmtBytes(u.used)}${u.limit ? ` of ${fmtBytes(u.limit)}` : ''}</span>${loose}</p>${full ? `<p class="disk-full">⚠ ${full}</p>` : ''}`
  }

  /** The Registry tab: the sandbox's images, their scan results, and whether they can be pulled without a login. */
  function registryTable(d, sandbox) {
    const use = registryUse(d.usage)
    if (!d.repos.length) return `${d.usage && (d.usage.full || d.usage.loose) ? use : ''}<p class="muted">No images yet — push one: <code>docker push ${esc(d.registry)}/${esc(sandbox)}/&lt;app&gt;:1</code></p>`
    const state = v => v.state === 'clean' ? '<span class="ok">clean</span>'
      : v.state === 'flagged' ? '<span class="warn">flagged</span>'
      : v.state === 'error' ? `<span class="warn" title="${esc(v.error || '')}">scan failed</span>`
      : '<span class="muted">scanning…</span>'
    return use + d.repos.map(r => {
      const app = r.repo.split('/').slice(1).join('/')
      const clean = r.versions.length > 0 && r.versions.every(v => v.state === 'clean')
      const access = !d.public_pull ? 'private — a login is needed to pull' : clean ? 'public — anyone can pull' : 'private — not pullable without a token'
      const rows = r.versions.map(v => `<tr${keepRow(v.state === 'flagged' || v.state === 'error')}>
        <td class="tcp">${esc(d.registry)}/${esc(r.repo)}:${esc(v.tags[0] || v.digest.slice(7, 19))}</td>
        <td>${state(v)}${v.findings.length ? `<ul class="findings">${v.findings.map(f => `<li>${esc(f.file)} — ${esc(f.rule)}${f.sample ? ` <code>${esc(f.sample)}</code>` : ''}</li>`).join('')}</ul>` : ''}</td>
        <td><button class="link danger-link" data-delete-app="${esc(app)}" data-delete-digest="${esc(v.digest)}">Delete</button></td>
      </tr>`)
      return `<h3 class="repo">${esc(r.repo)} <span class="muted">· ${access}</span></h3>` + table(['Image', 'Scan', ''], rows, '', moreList(`panel registry ${r.repo}`, 'images'))
    }).join('')
  }

  // ---------- the Containers tab (GET /sandboxes/:name/containers) ----------
  /** Under a list of its Docker that was too long to give whole */
  const moreNote = d => d.more ? '<p class="muted">There are more, not shown here: use Docker in the sandbox to see them all.</p>' : ''
  function containersTable(d) {
    if (!d.containers.length) return `<p class="muted">No containers in this sandbox's Docker yet.</p>`
    const rows = d.containers.map(c => {
      const running = c.state === 'running'
      // It ended with an error; 137 and 143 a normal stop gives too
      const code = /^Exited \((\d+)\)/.exec(c.status || '')?.[1]
      const trouble = c.state === 'restarting' || c.state === 'dead' || /unhealthy/.test(c.status || '') || (!!code && !['0', '137', '143'].includes(code))
      const service = c.project ? `${esc(c.project)}${c.service ? ` / ${esc(c.service)}` : ''}` : '<span class="muted">—</span>'
      return `<tr${keepRow(trouble)}><td>${esc(c.name)}</td><td>${service}</td><td class="tcp">${esc(c.image)}</td>
        <td${running ? '' : ' class="muted"'}>${esc(c.status || c.state)}</td>
        <td>${running ? `<button data-container-terminal="${esc(c.name)}">Terminal</button>` : ''}</td></tr>`
    })
    return table(['Container', 'Project / service', 'Image', 'State', ''], rows, '', moreList('panel containers', 'containers')) + moreNote(d)
      + `<p class="muted">Terminal opens a shell in the container in a new tab, as the container's own user, in its working directory. Closing the tab ends the shell.</p>`
  }

  // ---------- the Files tab (GET /sandboxes/:name/files) ----------
  const fileSize = b => b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${Math.round(b / 1024)} KB` : fmtBytes(b)
  const VOLUME_ROOT = /^\/var\/lib\/docker\/volumes\/[^/]+\/_data/
  // A VM sandbox (no Docker) has no inner Docker volumes: no Volumes chip
  const rootChips = (roots, on, ctx = {}) => roots.map(r => `<button class="files-root${r === on ? ' on' : ''}" data-files-path="${esc(r)}">${esc(r)}</button>`).join('')
    + (ctx.docker === false ? '' : `<button class="files-root${on === 'volumes' ? ' on' : ''}" data-files-volumes title="The volumes of the apps in this sandbox's own Docker">Volumes</button>`)
  const userName = u => u.service && u.service !== u.name ? `${u.service} (${u.name})` : u.name
  function filesView(d, ctx) {
    const href = p => `/sandboxes/${encodeURIComponent(ctx.name)}/files/content?path=${encodeURIComponent(p)}`
    // In a volume of the inner Docker: its folder is the root, shown by the volume's name
    const volRoot = VOLUME_ROOT.exec(d.path)?.[0]
    const root = volRoot || d.roots.find(r => d.path === r || d.path.startsWith(`${r}/`)) || d.roots[0]
    const rootLabel = volRoot ? volRoot.split('/')[5] : root
    let at = root
    const crumbs = [`<button class="link" data-files-path="${esc(root)}">${esc(rootLabel)}</button>`,
      ...d.path.slice(root.length).split('/').filter(Boolean).map(seg => { at += `/${seg}`; return `<button class="link" data-files-path="${esc(at)}">${esc(seg)}</button>` })].join(' / ')
    const rows = d.entries.map(e => {
      const p = `${d.path}/${e.name}`
      const name = e.type === 'dir' ? `<button class="link" data-files-path="${esc(p)}">${esc(e.name)}/</button>`
        : e.type === 'file' ? `<a href="${href(p)}" download>${esc(e.name)}</a>`
        : `<span class="muted" title="${e.type === 'link' ? 'a link' : 'not a regular file'}">${esc(e.name)}${e.type === 'link' ? ' →' : ''}</span>`
      return `<tr><td class="files-name">${name}</td><td>${e.type === 'dir' ? '<span class="muted">—</span>' : fileSize(e.size)}</td><td class="muted">${relativeAge(new Date(e.mtime), ctx.now)}</td><td><button class="link danger-link" data-files-delete="${esc(p)}">Delete</button></td></tr>`
    })
    const running = volRoot ? (ctx.volume?.containers || []).filter(u => u.running) : []
    const warning = running.length ? `<p class="warn files-warn">${running.map(u => esc(userName(u))).join(', ')} ${running.length === 1 ? 'is' : 'are'} running and using this volume: a copy of a database's files taken while it runs may not be consistent, and changes here may surprise it. Stop the app first for that.</p>` : ''
    const note = volRoot ? "A volume of an app in this sandbox's own Docker; it is kept over a deep sleep. Uploaded files belong to root (readable by everyone)."
      : ctx.docker === false ? `Only ${d.roots.join(', ')} are shown here. Kept over a deep sleep: these, /usr and /var; anything outside them (a /data folder) is not.`
      : "Only /root, /home, /srv and /opt are shown: they are kept over a deep sleep. The apps' own data is under Volumes."
    return `<div class="files-roots">${rootChips(d.roots, volRoot ? 'volumes' : root, ctx)}</div>
      ${warning}
      <div class="files-bar"><span class="files-crumbs">${crumbs}</span>
        <span class="files-tools"><label class="button-like">Upload…<input type="file" multiple data-files-input hidden></label>
        <label class="button-like" title="A folder with everything in it">Upload folder…<input type="file" webkitdirectory data-files-input hidden></label>
        <form data-files-mkdir><input name="folder" placeholder="new folder" aria-label="New folder name" required><button>New folder</button></form>
        <a href="${href(d.path)}" download title="This folder as a .tar">Download folder</a></span></div>
      ${rows.length ? table(['Name', 'Size', 'Modified', ''], rows, 'files-table') : '<p class="muted files-empty">Empty: drop files or folders here, or Upload…</p>'}
      <p class="muted files-note">Drop files or whole folders here to upload them, up to ${fmtBytes(d.max_upload)} a file; folders that are not there yet are made. ${note}</p>
      <p class="muted" data-files-status hidden></p>`
  }

  // ---------- the Files tab's Volumes (GET /sandboxes/:name/volumes) ----------
  function volumesView(d, ctx) {
    const roots = ctx.roots || ['/root', '/home', '/srv', '/opt']
    const rows = d.volumes.map(v => {
      const users = v.containers.length ? v.containers.map(u => `${esc(userName(u))} <span class="muted">at ${esc(u.mount)}${u.running ? '' : ', stopped'}</span>`).join('<br>') : '<span class="muted">no container</span>'
      return `<tr><td class="files-name"><button class="link" data-files-path="${esc(v.path)}">${esc(v.name)}/</button></td><td>${v.project ? esc(v.project) : '<span class="muted">—</span>'}</td><td>${users}</td></tr>`
    })
    return `<div class="files-roots">${rootChips(roots, 'volumes', ctx)}</div>
      ${rows.length ? table(['Volume', 'Project', 'Used by'], rows, 'files-table') : `<p class="muted files-empty">No volumes in this sandbox's Docker yet.</p>`}${moreNote(d)}
      <p class="muted files-note">The volumes of the apps in this sandbox's own Docker (a database's data, an app's uploads). They are kept over a deep sleep.</p>
      <p class="muted" data-files-status hidden></p>`
  }

  /** The tabs shown: Simple has only Apps, Outgoing, Keys and Details; a VM sandbox (no Docker) has no Containers */
  const SIMPLE_TABS = ['apps', 'egress', 'keys', 'settings']
  const tabsOf = ctx => (ctx.simple ? TABS.filter(([id]) => SIMPLE_TABS.includes(id)) : TABS).filter(([id]) => !(id === 'containers' && ctx.docker === false))

  /** Right after a click, from the list's row: the new sandbox's name and status at once, never the previous one's
   * details while its own load (on a slow or busy server that takes seconds) */
  function loadingPanel(s, ctx) {
    return `<div class="panel-head">${title(s.name, ctx, s.title)}<span class="status ${esc(statusClass(s))}">${esc(statusLabel(s.status))}</span></div>
      <p class="muted">Loading…</p>`
  }

  /**
   * Beside the open tab, always in view: what is looked at often and changed seldom. Each box is a part of a tab (data-side:
   * its id), where it can be changed; with that tab open it is not shown twice (ui/app.js, selectTab).
   */
  function sideColumn(s, ctx, tab) {
    const never = v => v === 'off'
    const backup = s.backup && (s.backup.enabled || s.backup.problem) ? s.backup : null
    const boxes = [
      // Simple has no Resources tab
      ...(!ctx.simple && (s.limits || s.disk) ? [['resources', `<h2>Resources</h2><div data-resources>${resourcesTable(s)}</div>`]] : []),
      ['settings', `<h2>Sleep</h2>${table(null, [
        kv('Without traffic', never(s.idle_timeout) ? 'never sleeps' : `sleeps after ${esc(s.idle_timeout || '—')}`),
        kv('Asleep', never(s.deep_sleep_after) ? 'no deep sleep' : `deep sleep after ${esc(s.deep_sleep_after || '—')}`),
      ])}`],
      ...(warnings(s) ? [['settings', warnings(s)]] : []),
      ...(backup ? [['settings', `<h2>Backups</h2>${table(null, [kv('Last', `${backup.last_success ? `<span title="${esc(new Date(backup.last_success).toLocaleString())}">${esc(ago(backup.last_success, ctx.now))}</span>` : '<span class="muted">none yet</span>'}${backupMark(s)}`)])}`]] : []),
    ]
    return `<aside class="details-side" aria-label="At a glance"${boxes.every(([id]) => id === tab) ? ' hidden' : ''}>${boxes.map(([id, html]) =>
      `<div class="ov-box" data-side="${id}"${id === tab ? ' hidden' : ''}>${html}</div>`).join('')}</aside>`
  }

  function renderPanel(s, ctx) {
    const notRunning = what => sealed(s) ? `<p class="muted">The sandbox sleeps and is locked: unlock it to see its ${what}.</p>`
      : `<p class="muted">The sandbox is ${esc(statusLabel(s.status))}: wake it to see its ${what}.</p><div class="actions"><button data-act="start">Wake</button></div>`
    const shown = tabsOf(ctx)
    const tab = shown.some(([id]) => id === ctx.tab) ? ctx.tab : 'apps'
    const tabs = shown.map(([id, label]) => `<button role="tab" id="tab-${id}" aria-selected="${id === tab}" aria-controls="tabpanel-${id}" tabindex="${id === tab ? 0 : -1}" data-tab="${id}">${label}</button>`).join('')
    const body = {
      apps: appsTab(s, ctx),
      access: accessTab(s, ctx),
      resources: `<div data-resources>${resourcesTable(s)}</div><div class="actions"><button data-act="resources">Change limits…</button></div>${mountsSection(s, ctx)}`,
      registry: '<div data-registry><p class="muted">Loading…</p></div>',
      // GET /sandboxes/:name/egress, through ui/egress.js
      egress: '<div data-egress><p class="muted">Loading…</p></div>',
      // GET /sandboxes/:name/keys, through ui/keys.js
      keys: '<div data-keys><p class="muted">Loading…</p></div>',
      containers: s.status === 'running' ? '<div data-containers><p class="muted">Loading…</p></div>'
        : notRunning('containers'),
      files: s.status === 'running' ? '<div data-files><p class="muted">Loading…</p></div>'
        : notRunning('files'),
      settings: settingsTab(s, ctx),
    }
    return `${header(s, ctx)}
      <div class="tabs" role="tablist" aria-label="Sandbox details">${tabs}</div>
      <p class="error" data-act-error hidden></p>
      <div class="details-cols"><div class="ov-box details-main">
      ${shown.map(([id]) => `<div role="tabpanel" id="tabpanel-${id}" aria-labelledby="tab-${id}" data-tabpanel="${id}"${id === tab ? '' : ' hidden'}>${body[id]}</div><!--/${id}-->`).join('')}
      </div>${sideColumn(s, ctx, tab)}</div>`
  }

  // ---------- overview (GET /sandboxes/summary + the list) ----------
  /** The counts of these sandboxes, with quota and archived from the server's summary (the list itself is fresher). */
  function countsOf(list, quota, archived) {
    // Being created: it takes a place already
    const running = list.filter(s => s.status === 'running' || s.status === 'creating').length
    const deep_sleep = list.filter(s => s.status === 'deep_sleep').length
    return { quota, total: list.length, free: quota === null ? null : Math.max(0, quota - running), running, asleep: list.length - running - deep_sleep, deep_sleep, archived }
  }

  function ring(used, max) {
    const C = 2 * Math.PI * 12, f = max ? Math.min(1, used / max) : 0
    return `<svg class="ov-ring" viewBox="0 0 30 30" aria-hidden="true"><circle class="track" cx="15" cy="15" r="12"/>${f > 0 ? `<circle class="fill${f >= 1 ? ' full' : ''}" cx="15" cy="15" r="12" stroke-dasharray="${(f * C).toFixed(1)} ${C.toFixed(1)}"/>` : ''}</svg>`
  }
  const card = (cls, label, icon, num, sub, href) =>
    `<${href ? `a href="${esc(href)}"` : 'div'} class="ov-card ${cls}"><div class="ov-top"><span>${label}</span>${icon}</div><div class="ov-num">${num}</div><div class="ov-sub">${sub}</div><span class="ov-glow"></span></${href ? 'a' : 'div'}>`
  const dot = cls => `<span class="ov-dot ${cls}"></span>`

  /**
   * The Overview page. sum: GET /sandboxes/summary; list: GET /sandboxes (the caller's, or for the admin everyone's).
   * ctx.isAdmin: the server view (users' sandboxes against SANDBOX_MAX_TOTAL, host resources, disk, owners).
   */
  /** The suggested SANDBOX_MAX_TOTAL for the host (services/capacity.ts), against the one set. */
  /** The ready sandboxes (SANDBOX_POOL), and those that could not be removed */
  function readyLines(pool) {
    if (!pool) return ''
    const how = pool.ready >= pool.wanted ? '' : pool.filling ? 'one is being made' : pool.why ? `waiting: ${pool.why}` : ''
    const line = pool.wanted ? `<p>${esc([`Ready sandboxes: ${pool.ready} of ${pool.wanted}`, pool.memory === null ? '' : fmtBytes(pool.memory), how].filter(Boolean).join(' · '))}</p>` : ''
    return line + pool.stuck.map(s => `<p class="warn">${esc(`${s.name} could not be removed (tried ${s.failures} time${s.failures === 1 ? '' : 's'}): ${s.error}`)}</p>`).join('')
  }
  function suggestion(cap, lim) {
    if (!cap) return ''
    const by = { cpu: 'CPU', memory: 'memory', disk: 'disk' }[cap.by]
    const why = cap.by === 'disk'
      ? `the disk holds about ${cap.disk} sandboxes at their disk limit, asleep ones too`
      : `${cap.ideal} can use their full CPU and memory limits at once (${by} first), twice that since most idle or sleep`
    const over = lim && lim > cap.suggested * 1.5 ? `<br><span class="warn">⚠ SANDBOX_MAX_TOTAL is ${lim}: more running at once than the host can serve when they all work</span>` : ''
    return `<p class="ov-suggest">Suggested server limit: <strong>${cap.suggested}</strong> running <span class="muted">· ${why}</span>${over}</p>`
  }

  const byDay = at => new Date(at).toLocaleDateString()
  /** What a user has in all, of what they may have. st null: being counted */
  function storageBox(st) {
    const all = !st ? '<p class="muted">being counted</p>'
      : `<div class="ov-storage">${st.limit ? meter(st.used, st.limit) : ''}<strong>${fmtBytes(st.used)}</strong>${st.limit ? ` of ${fmtBytes(st.limit)}` : ''}</div>
        <p class="ov-note">sandboxes ${fmtBytes(st.sandboxes)} · images ${fmtBytes(st.images)} · archives ${fmtBytes(st.archives)}</p>
        ${st.removed_images ? `<p class="ov-note">images of deleted sandboxes ${fmtBytes(st.removed_images)}, ${st.removed_images_until ? `the last go on ${byDay(st.removed_images_until)}` : 'until you delete them with their archive, or the admin does'}</p>` : ''}`
    return `<section class="ov-box"><h2>Storage</h2>${all}</section>`
  }

  function overviewHtml(sum, list, ctx) {
    const name = n => esc(ctx.shortName ? ctx.shortName(n) : n)
    const sorts = ctx.sorts || {}
    const c = countsOf(list, sum.quota ?? null, sum.archived ?? 0)
    const listHref = q => ctx.isAdmin ? `/admin${q ? `?${q}` : ''}` : '/'
    let first
    if (ctx.isAdmin) {
      // Only running sandboxes take a place: asleep or in deep sleep they take none
      const taking = list.filter(s => s.status === 'running')
      const used = taking.length, adm = taking.filter(s => (s.owner || 'admin') === 'admin').length
      const ofAdmin = adm ? ` · ${adm} of them the admin's` : ''
      const lim = sum.server_limit
      first = lim
        ? card('allowed', 'Sandbox places used', ring(used, lim), `${used}<small> / ${lim}</small>`, `server limit · ${Math.max(0, lim - used)} free${ofAdmin}`, listHref(''))
        : card('allowed', 'Sandbox places used', ring(0, 1), `${used}`, `no server limit${ofAdmin}`, listHref(''))
    } else if (sum.server_full) {
      first = card('allowed warn', 'Server', '⚠', 'full', 'the server is full: ask the administrator', '/')
    }
    // A user's quota counts running sandboxes only: asleep and deep-sleeping ones are free
    const q = ctx.isAdmin ? null : c.quota
    // SANDBOX_QUOTA_MAX: above the guarantee while the server has room (max_running null: no maximum)
    const max = ctx.isAdmin || q === null ? q : sum.max_running === undefined ? q : sum.max_running
    const room = max === null ? 'more while the server has room' : `up to ${max} while the server has room`
    const runningSub = q === null ? (c.running ? 'awake, serving' : 'nothing awake')
      : max !== null && c.running >= max ? 'limit reached: Wake lets you choose one to put to sleep'
      : max === q ? `${q - c.running} more can run`
      : c.running >= q ? `above the ${q} guaranteed · ${room}` : `${q - c.running} more guaranteed · ${room}`
    const over = list.filter(s => s.disk?.over), full = list.filter(s => !s.disk?.over && diskMarked(s.disk))
    // Backups on the server (the admin): a problem, or a failed upkeep, gets a card at the top
    const bk = ctx.isAdmin && sum.backups ? { problems: list.filter(s => s.backup && s.backup.problem).length, upkeep: !!sum.backups.upkeep && sum.backups.upkeep.result === 'failed' } : null
    const cards = [
      ...(first ? [first] : []),
      card('running', 'Running', dot('running'),
        q === null ? c.running : `${c.running}<small> / ${q}</small>`,
        runningSub,
        listHref(ctx.isAdmin ? 'status=running' : '')),
      card('asleep', 'Asleep', dot('asleep'), c.asleep, ctx.isAdmin ? 'wake on the next request' : 'wake on the next request · not counted', listHref(ctx.isAdmin ? 'status=exited' : '')),
      card('deep', 'Deep sleep', dot('deep'), c.deep_sleep, 'containers freed, data kept · not counted', listHref(ctx.isAdmin ? 'status=deep_sleep' : '')),
      card('archived', 'Archived', dot('archived'), c.archived, !ctx.isAdmin && sum.storage && sum.storage.limit ? 'deleted, kept · count in your storage' : 'deleted, kept, not counted', '/archived'),
      ...(over.length || full.length ? [card('warn', 'Disk', '⚠', over.length + full.length, [over.length ? `${over.length} over its disk limit` : '', full.length ? `${full.length} almost full` : ''].filter(Boolean).join(' · '), listHref(''))] : []),
      ...(bk && (bk.problems || bk.upkeep) ? [card('warn', 'Backups', '⚠', bk.problems || 'failed', [bk.problems ? `${bk.problems} with a problem` : '', bk.upkeep ? 'the upkeep failed' : ''].filter(Boolean).join(' · '), '#ov-backups')] : []),
    ]
    // The admin's bar is the server's places: running sandboxes against the limit (asleep ones take none); otherwise the split of the list
    const lim = ctx.isAdmin ? sum.server_limit : null
    // A user's: against their running limit while they have fewer sandboxes than that (two of two is not full)
    const runMax = ctx.isAdmin ? null : sum.max_running ?? c.quota
    const whole = lim ? Math.max(lim, c.running) : runMax ? Math.max(runMax, c.total) : c.total
    const pct = n => whole ? (n / whole * 100).toFixed(1) : 0
    const stack = `<div class="ov-stack"><span class="r" style="width:${pct(c.running)}%"></span>${lim ? '' : `<span class="a" style="width:${pct(c.asleep)}%"></span><span class="d" style="width:${pct(c.deep_sleep)}%"></span>`}</div>
      <div class="ov-legend"><span>${dot('running small')}${c.running} running</span><span>${dot('asleep small')}${c.asleep} asleep</span><span>${dot('deep small')}${c.deep_sleep} deep sleep</span>${lim ? `<span>${Math.max(0, lim - c.running)} free of ${lim} places</span>` : ''}</div>`
    let out = `<div class="ov-cards">${cards.join('')}</div>${stack}`
    // The admin: what to install for the default runtime (services/dockerWarnings.ts)
    if (sum.runtime_hint) out += `<p class="ov-note ov-hint">⚠ ${esc(sum.runtime_hint)}</p>`

    if (ctx.isAdmin) {
      const r = sum.resources
      const w = (v, max) => Math.min(100, v / max * 100).toFixed(1)
      // The whole server (sandboxes and everything else on the host) as a lighter layer under the sandboxes' own, where
      // the server could read it
      const row = (label, use, res, max, server, unit, suffix = '') => {
        const srv = typeof server === 'number'
        const val = srv
          ? `${unit(use)} sandboxes · ${unit(server)} whole server · of ${unit(max)}${suffix}`
          : `${unit(use)} of ${unit(max)}${suffix}`
        return `<div class="ov-meterrow"><span>${label}</span><div class="ov-meter"><span class="res" style="width:${w(res, max)}%"></span>${srv ? `<span class="srv" style="width:${Math.max(1, w(server, max))}%"></span>` : ''}<span class="use" style="width:${Math.max(1, w(use, max))}%"></span></div><span class="ov-val">${val} <span class="muted">· ${unit(res)}${suffix} reserved</span></span></div>`
      }
      const res = r
        ? row('CPU', r.cpu.used, r.cpu.reserved, r.cpu.host, r.cpu.server, v => `${Number(v.toFixed(2))}`, ' cores') + row('Memory', r.memory.used, r.memory.reserved, r.memory.host, r.memory.server, fmtBytes)
        : '<p class="muted">not available</p>'
      const top = list.filter(s => s.disk && s.disk.used !== null).sort((a, b) => b.disk.used - a.disk.used).slice(0, 4)
      const disk = r ? `<div class="ov-big">${fmtBytes(r.disk.used)}</div><div class="muted">used by ${list.length} sandbox${list.length === 1 ? '' : 'es'}${r.disk.over ? ` · <span class="warn">⚠ ${r.disk.over} over its limit</span>` : ''}</div>` : ''
      const topList = `<ul class="ov-top3">${top.map(s => `<li class="${diskMarked(s.disk) ? 'over' : ''}"><span>${diskMarked(s.disk) ? '⚠ ' : ''}${name(s.name)}</span><span class="bar"><span style="width:${Math.min(100, s.disk.used / s.disk.limit * 100).toFixed(1)}%"></span></span><span class="v">${fmtBytes(s.disk.used)}</span></li>`).join('')}</ul>`
      // Why its limits only warn here, or which sandboxes have no hard one yet
      const waiting = list.filter(s => s.disk?.waits)
      const limits = r?.disk.hard === false ? (r.disk.why ? `<p class="ov-note">The disk limits only warn here: ${esc(r.disk.why)}. On a Linux server <code>check-host.sh</code> says how to get hard ones.</p>` : '')
        : waiting.length ? `<p class="ov-note">Their hard disk limit, or that of some of their files, comes with their next start: ${waiting.slice(0, 10).map(s => name(s.name)).join(', ')}${waiting.length > 10 ? ` and ${waiting.length - 10} more` : ''}.</p>` : ''
      out += `<div class="ov-grid2"><section class="ov-box"><h2>Host resources</h2>${res}<p class="ov-note">Solid: what running sandboxes use now${r && typeof r.cpu.server === 'number' ? '; lighter: the rest of the server (Purgatorium, Traefik, Docker, the system)' : ''}. Striped: what their limits reserve. Asleep sandboxes use nothing.</p>${readyLines(r && r.pool)}${suggestion(r && r.capacity, sum.server_limit)}</section>
        <section class="ov-box"><h2>Disk</h2>${disk}${topList}${limits}</section></div>`
      const owners = (sum.by_owner || []).map(o => ({ ...o, ...countsOf(list.filter(s => (s.owner || 'admin') === o.owner), o.quota, o.archived) }))
      const ownerCols = [
        { label: 'Owner', value: o => ownerName(o.owner) }, { label: 'Sandboxes', desc: true, value: o => o.total },
        { label: 'Running', desc: true, value: o => o.running }, { label: 'Asleep', desc: true, value: o => o.asleep },
        { label: 'Deep sleep', cls: 'ov-hide', desc: true, value: o => o.deep_sleep }, { label: 'Archived', cls: 'ov-hide', desc: true, value: o => o.archived },
        ...(owners.some(o => o.storage !== undefined) ? [{ label: 'Storage', desc: true, title: 'Sandboxes, images and archives together', value: o => o.storage ? o.storage.used : null }] : []),
      ]
      const storageCell = st => st === undefined ? '' : `<td>${st === null ? '<span class="muted">being counted</span>'
        : `${st.limit ? meter(st.used, st.limit) : ''}${fmtBytes(st.used)}${st.limit ? ` <span class="muted">/ ${fmtBytes(st.limit)}</span>` : ''}`}</td>`
      const ownerRows = sortRows(owners, ownerCols, sorts['ov-owners']).map(o => {
        const qb = o.quota === null ? '' : `<span class="ov-qbar${o.running >= o.quota ? ' full' : ''}"><span style="width:${Math.min(100, o.running / o.quota * 100).toFixed(1)}%"></span></span>`
        return `<tr><td><a href="/admin?owner=${encodeURIComponent(o.owner)}">${esc(o.owner === 'admin' ? 'admin API' : o.owner)}</a></td><td>${o.total}</td><td>${qb}${dot('running small')}${o.running} / ${o.quota === null ? '∞' : o.quota}${o.quota !== null && o.max_running !== undefined && o.max_running !== o.quota ? ` (+${o.max_running === null ? '∞' : o.max_running - o.quota})` : ''}</td><td>${dot('asleep small')}${o.asleep}</td><td class="ov-hide">${dot('deep small')}${o.deep_sleep}</td><td class="ov-hide">${o.archived}</td>${storageCell(o.storage)}</tr>`
      }).join('')
      if (sum.backups) out += backupsOverview(sum.backups, list, ctx)
      out += `<section class="ov-box"><h2>Per owner</h2><div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-owners', ownerCols, sorts['ov-owners'])}</thead><tbody${moreList('ov-owners', 'owners')}>${ownerRows}</tbody></table></div><p class="ov-note">An owner opens All sandboxes, filtered to them.</p></section>`
    } else if (sum.storage !== undefined) out += storageBox(sum.storage)
    if (!ctx.isAdmin && list.length) {
      const label = { running: 'running', exited: 'asleep', deep_sleep: 'deep sleep' }
      const cls = { running: 'running', deep_sleep: 'deep' }
      const cols = [
        { label: 'Name', value: s => s.title || (ctx.shortName ? ctx.shortName(s.name) : s.name) }, { label: 'Status', value: statusValue },
        { label: 'Disk', desc: true, value: diskValue },
      ]
      out += `<section class="ov-box"><h2>Your sandboxes</h2><div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-mine', cols, sorts['ov-mine'])}</thead><tbody${moreList('ov-mine', 'sandboxes')}>${sortRows(list, cols, sorts['ov-mine']).map(s => `<tr${keepRow(diskMarked(s.disk))}><td><strong>${nameHtml(s.name, s.title, ctx.shortName ?? (n => n))}</strong></td><td>${dot(`${cls[s.status] || 'asleep'} small`)}${label[s.status] || esc(s.status)}</td><td>${s.disk && s.disk.used !== null ? `${diskMarked(s.disk) ? '⚠ ' : ''}${fmtBytes(s.disk.used)} <span class="muted">/ ${fmtBytes(s.disk.limit)}</span>` : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div></section>`
    }
    return out
  }

  /** Overview's box of removed sandboxes' names (admin): each stays its owner's until it is freed here */
  function removedNamesBox(names, now = Date.now(), sort = null) {
    if (!names.length) return ''
    const cols = [
      { label: 'Name', value: n => n.name }, { label: 'Owner', value: n => n.owner || '' }, { label: 'Removed', desc: true, value: n => timeValue(n.removed_at) },
      { label: 'Images', title: 'Whether something was pushed to the registry under it', value: n => n.images ? 0 : 1 }, { label: '' },
    ]
    const count = new Map()
    for (const n of names) count.set(n.owner, (count.get(n.owner) || 0) + 1)
    const many = n => count.get(n.owner) > 1 ? ` <span class="muted">(${count.get(n.owner)} names)</span>` : ''
    const rows = sortRows(names, cols, sort).map(n => `<tr><td>${esc(n.name)}</td><td>${n.owner ? esc(n.owner === 'admin' ? 'admin API' : n.owner) + many(n) : '<span class="muted">not known</span>'}</td><td>${n.removed_at ? `<span title="${esc(n.removed_at)}">${esc(relativeAge(new Date(n.removed_at), now))}</span>` : '<span class="muted">—</span>'}</td><td>${n.images ? `yes${esc(untilDay(n.images_until))}` : 'no'}</td><td><button type="button" class="link" data-name-free="${esc(n.name)}" title="Delete its images, then anybody may use the name">Free…</button></td></tr>`).join('')
    return `<section class="ov-box"><h2>Names of removed sandboxes</h2><div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-names', cols, sort)}</thead><tbody${moreList('ov-names', 'names')}>${rows}</tbody></table></div><p class="ov-note">The name stays its owner's: a backup of the sandbox can be restored under it. ${names.some(n => n.images_until) ? 'The images go from the registry by themselves on the day in the list. ' : ''}Freeing a name deletes its images at once; then anybody may use it.</p></section>`
  }

  /**
   * Overview's Users table (admin): one row per account, newest last seen first. An owner from before the stats were
   * kept has no dates and no delete button (nothing stored to delete).
   */
  function usersTable(users, now = Date.now(), sort = null) {
    if (!users.length) return ''
    const ago = iso => iso ? `<span title="${esc(iso)}">${esc(relativeAge(new Date(iso), now))}</span>` : '<span class="muted">—</span>'
    const cols = [
      { label: 'Account', value: u => u.sub }, { label: 'Last seen', desc: true, value: u => timeValue(u.last_seen) },
      { label: 'Last sign-in', cls: 'ov-hide', desc: true, value: u => timeValue(u.last_sign_in) }, { label: 'Sign-ins', desc: true, value: u => u.sign_ins },
      { label: 'Sandboxes', desc: true, title: 'Sandboxes now / created since the stats were kept', value: u => u.sandboxes_now },
      { label: 'Last API use', cls: 'ov-hide', desc: true, value: u => timeValue(u.last_api_use) },
      { label: 'First seen', cls: 'ov-hide', desc: true, value: u => timeValue(u.first_seen) }, { label: '' },
    ]
    const rows = sortRows(users, cols, sort).map(u => {
      const never = u.first_seen && !u.sandboxes_created && !u.sandboxes_now
      return `<tr data-user="${esc(u.sub)}"><td>${esc(u.sub)}${never ? ' <span class="tag muted">no sandbox yet</span>' : ''}</td><td>${ago(u.last_seen)}</td><td class="ov-hide">${ago(u.last_sign_in)}</td><td>${u.sign_ins}</td><td>${u.sandboxes_now} / ${u.sandboxes_created}</td><td class="ov-hide">${ago(u.last_api_use)}</td><td class="ov-hide">${ago(u.first_seen)}</td><td>${u.first_seen ? `<button type="button" class="link" data-user-delete="${esc(u.sub)}" title="Forget this row (the account and its sandboxes stay)">Delete</button>` : ''}</td></tr>`
    }).join('')
    return `<section class="ov-box"><h2>Users</h2><p><button type="button" class="danger" data-sign-out-all>Sign everyone out</button></p><div class="ov-tablewrap"><table class="ov-table"><thead>${headRow('ov-users', cols, sort)}</thead><tbody${moreList('ov-users', 'users')}>${rows}</tbody></table></div><p class="ov-note">Sandboxes: owned now / created. Kept until deleted here; an owner without dates has had sandboxes since before the stats were kept.</p></section>`
  }

  /**
   * The Access cell of a token row. A creator token (Claude desktop) says how many sandboxes it made, names on hover;
   * names = the existing sandbox names (a Set), or null when the list is unknown (no "(deleted)" then).
   */
  function tokenAccess(t, names, shortName) {
    if (t.kind === 'creator') {
      const list = t.sandboxes || []
      return `<span title="${esc(list.map(shortName).join(', '))}">Claude desktop: ${list.length} ${list.length === 1 ? 'sandbox' : 'sandboxes'}</span>`
    }
    if (!t.sandbox) return 'all sandboxes'
    return `${esc(shortName(t.sandbox))}${!names || names.has(t.sandbox) ? '' : ' <span class="muted">(deleted)</span>'}`
  }

  /**
   * The line a user pastes into Claude Code to link a project folder to a sandbox (it opens a browser page to approve).
   * Only plain URL and name characters go in: nothing that reads as more than one word.
   */
  function initCommand(url, sandboxShort) {
    const u = String(url).replace(/\/+$/, '')
    if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(u)) throw new Error(`not an address: ${u}`)
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(sandboxShort)) throw new Error('not a sandbox name')
    return `/p9m:init ${u} ${sandboxShort}`
  }

  /** The sandbox whose details are shown is gone from the list (archived in another tab or by the admin): not one being created. */
  /**
   * What the panel is drawn from, without what changes on every poll: the seconds left and when it sleeps (a session
   * kept alive moves stops_at on every request), the CPU, memory and disk use, when the Claude login was looked for. Only whether
   * there is a countdown counts: the countdown itself is moved in place (app.js showPanel).
   */
  const panelKey = s => JSON.stringify({ ...s, starter_stack: s.starter_stack && { since: s.starter_stack.since, error: s.starter_stack.error }, stops_in: undefined, deep_sleep_in: undefined,
    stops_at: s.stops_at != null || s.stops_in != null, deep_sleep_at: s.deep_sleep_at != null || s.deep_sleep_in != null,
    usage: undefined, disk: s.disk && { limit: s.disk.limit, hard: !!s.disk.hard, waits: !!s.disk.waits }, claude_login: s.claude_login?.stored })
  // ---------- the New dialog ----------
  /** What the New dialog asks for: data is its form's; begins: the sleep times it opened with (untouched ones are the server's) */
  function newSandboxBody(data, innerStack, begins) {
    // Its page is there within seconds, and says while the template's images are still on their way
    const body = { create_inner_stack: innerStack, ...(innerStack ? { stack_in_background: true } : {}) }
    if ((data.title || '').trim()) body.title = data.title.trim()
    for (const k of ['template', 'runtime', 'cpus', 'memory']) if (data[k]) body[k] = data[k]
    const keys = (data.ssh_keys || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    if (keys.length) body.ssh_keys = keys
    for (const k of ['idle_timeout', 'deep_sleep_after']) if (data[k] && data[k] !== begins[k]) body[k] = data[k]
    return body
  }
  /** A runtime's (or template's) line in the New dialog's picker: plain text, the caller escapes it */
  const runtimeOption = r => `${r.name}${r.beta ? ' (beta)' : ''} — ${r.description}${r.missing ? ` (cannot run here: ${r.missing})` : ''}`
  /** What stands in the list for one whose name is not known yet: no real name has a bracket */
  function unnamedKey(prefix, pending) {
    for (let n = 1; ; n++) { const key = `${prefix}-(new${n > 1 ? ` ${n}` : ''})`; if (!pending.has(key)) return key }
  }
  /** Its name is known: it goes on under that one, until the list or its details bring it. Its page may be drawn before either */
  function nowNamed(pending, key, name, before) {
    const began = pending.get(key) ?? Date.now(); pending.delete(key); pending.set(name, began)
    before?.delete(key)
    // It is nobody else's row
    for (const names of before?.values() ?? []) names.add(name)
  }
  /** Those being created from this page that the list does not have, so that each sandbox is one row. A still unnamed one
   * goes once the list has a sandbox of one's own (me) that was not there when it was asked for (before: key → the names
   * then); asked for before the list was here: only one still being created */
  function pendingRows(list, pending, before, me) {
    const unnamed = [...pending.keys()].filter(name => name.endsWith(')')), taken = new Set(), listed = new Set()
    // The newest first: it can be the fewest
    for (const key of [...unnamed].reverse()) {
      const then = before?.get(key)
      const row = list.find(s => !taken.has(s.name) && !pending.has(s.name) && (s.owner === undefined || s.owner === me) && (then ? !then.has(s.name) : s.status === 'creating'))
      if (row) { taken.add(row.name); listed.add(key) }
    }
    return [...pending.keys()].filter(name => name.endsWith(')') ? !listed.has(name) : !list.some(s => s.name === name))
  }

  /** A sandbox of the list that is shown however far down it is: being made, or marked with a warning */
  const mustShow = s => !!(s.status === 'creating' || s.start_error || (s.apps_stale && !s.starting) || s.not_moved
    || s.backup?.problem || diskMarked(s.disk) || Number(s.egress?.waiting) > 0)

  // ---------- several sandboxes of the list at once ----------
  const STILL = ['running', 'starting', 'creating']
  /** What can be done with several: as each one's own page offers it (a locked one that sleeps is not woken) */
  const GROUP_FITS = {
    start: s => !STILL.includes(s.status) && !s.locked,
    stop: s => s.status === 'running',
    'deep-sleep': s => s.status === 'running' || s.status === 'exited' || s.status === 'created',
    delete: s => s.status !== 'creating',
  }
  /** Those of these sandboxes the action is for, by name; one something runs on already (busy) is left out */
  const groupOf = (action, list, busy) => list.filter(s => !busy.has(s.name) && GROUP_FITS[action](s)).map(s => s.name)
  /** What became of it, in a line. failed: [{ name, message }]; the same message is said once */
  function groupResult(done, count, failed) {
    const by = new Map()
    for (const f of failed) by.set(f.message, [...(by.get(f.message) ?? []), f.name])
    return [...(count ? [`${count} ${done}.`] : []), ...[...by].map(([message, names]) => `${names.join(', ')}: ${message}`)].join(' ')
  }

  const vanished = (selected, list, pending) => !!selected && !pending.has(selected) && !list.some(s => s.name === selected)

  /**
   * The Connect dialog's commands for a TCP address (host:port), by where they go (data-connect-<key>). The TLS name is
   * the host alone. origin: this Purgatorium's, for the Windows script. certificate: everybody has to show one there
   * (strict), as a file with its key; Windows' script takes it from Windows' own list, by its issuer. In psql's quotes the shell opens no ~
   */
  function connectTexts(hostPort, { user, keyFile, origin, certificate, issuer } = {}) {
    const [host, port = '443'] = hostPort.split(':')
    const file = 'client.pem', shown = certificate ? ` -cert ~/${file}` : ''
    // With the sandbox's generated key (Download key saves it as <name>.key)
    const keyPath = keyFile ? `~/Downloads/${keyFile}` : ''
    const alias = host.split('.')[0]
    const login = `Host ${alias}
  HostName ${host}
  User ${user || '<user>'}${keyPath ? `\n  IdentityFile ${keyPath}` : ''}`
    const tls = `openssl s_client -quiet -connect %h:${port} -servername %h${shown}`
    return {
      psql: `psql "host=${host} port=${port} sslmode=require user=${user || 'postgres'} dbname=postgres${certificate ? ` sslcert=$HOME/${file} sslkey=$HOME/${file}` : ''}"`,
      redis: `redis-cli -h ${host} -p ${port} --tls --sni ${host}${certificate ? ` --cert ~/${file} --key ~/${file}` : ''}${user ? ` --user ${user}` : ''} -a <password>`,
      'ssh-cmd': `${keyPath ? `chmod 600 ${keyPath}\n` : ''}ssh ${keyPath ? `-i ${keyPath} ` : ''}-o ProxyCommand="${tls}" ${user || '<user>'}@${host}`,
      ssh: `${login}\n  ProxyCommand ${tls}`,
      // Windows: no openssl, and the one in Git hangs with Windows' own ssh (p9m-ssh.ps1 says why)
      'ssh-win-get': `mkdir -Force "$HOME/.ssh" | Out-Null
${certificate ? `$certificate = Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.HasPrivateKey -and $_.Issuer -like '${issuer || 'CN=Purgatorium *'}' } | Sort-Object NotAfter | Select-Object -Last 1
` : ''}iwr -UseBasicParsing ${origin}/assets/p9m-ssh.ps1${certificate ? ' -Certificate $certificate' : ''} -OutFile "$HOME/.ssh/p9m-ssh.ps1"`,
      'ssh-win': `${login}
  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& ~/.ssh/p9m-ssh.ps1 %h${port === '443' ? '' : ` -Port ${port}`}"`,
      'ssh-win-cmd': `ssh ${alias}`,
      openssl: `openssl s_client -quiet -connect ${host}:${port} -servername ${host}${shown}`,
    }
  }

  const api = { nameHtml, nameText, diskLimitKind, archivesPicked, goesIn, archiveColumns, archiveKept, archiveTotal, backupCount, certificateOpens, certificateColumns, invitationColumns, certificateState, certificateNote, certificateLevels, CERTIFICATES_OFF, certificateFile, connectTexts, groupOf, groupResult, keptAs, mustShow, moreList, newSandboxBody, runtimeOption, unnamedKey, nowNamed, pendingRows, alsoUnmounted, nowInDeepSleep, gonePanel, hasTyped, sortRows, nextSort, headRow, sandboxColumns, tokenColumns, SSH_KEY_COLUMNS, tabsOf, rootChips, portsEditor, portRow, portsFromForm, portsUnchanged, TCP_WARNING, backupsSection, backupsOverview, backupMark, movedMark, lockMark, backupCron, BACKUP_TEXT, vanished, panelKey, removedNamesBox, usersTable, tokenAccess, matchesFilter, loadingPanel, initCommand, filesView, volumesView, quotaLine, placesBadge, overviewHtml, countsOf, esc, TABS, statusLabel, statusClass, remaining, countdown, deepSleepCell, diskCell, diskBreakdown, elapsed, stopwatch, creatingPanel, fmtBytes, meter, portainerShown, parseCreated, relativeAge, appRows, resourcesTable, mountsSection, appNamesSection, registryTable, containersTable, renderPanel, STALE_APPS, STARTING_APPS, wakingHtml }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mPanel = api
})(typeof window !== 'undefined' ? window : globalThis)
