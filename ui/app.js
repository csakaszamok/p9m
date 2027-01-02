// Purgatorium UI: one script for the sandbox views ("mine", "all"), the settings views and the admin's Audit log (ui/audit.js).
const view = document.body.dataset.view
const isAdmin = document.body.dataset.role === 'admin'
const me = document.body.dataset.sub
// Simple or Advanced (body data-mode): Simple only hides things. A user is in it and may call no more than it needs,
// unless USER_CONSOLE=advanced: then they switch as the admin, and may call what their own token may (isAdmin hides the rest)
const simpleView = () => document.body.dataset.mode === 'simple'
const $ = sel => document.querySelector(sel)
// Shared with the details panel (ui/panel.js, loaded first)
const { esc, remaining, countdown, deepSleepCell, diskCell, statusLabel, statusClass, fmtBytes, meter } = window.P9mPanel

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    credentials: 'same-origin'
  })
  if (res.status === 401) { window.p9mSignedOut = true; location.href = '/login'; throw new Error('signed out') }
  const body = await res.json().catch(() => ({}))
  // The body travels with the error: a refused wake names the running sandboxes to choose from
  if (!res.ok) { const err = new Error(body.error || `HTTP ${res.status}`); err.body = body; err.status = res.status; throw err }
  return body
}

// Sandboxes are <prefix>-<name> (p9m by default).
const prefix = document.body.dataset.prefix || 'p9m'
const shortName = n => n.startsWith(`${prefix}-`) ? n.slice(prefix.length + 1) : n
/** The title the list has for a sandbox, if it has one; and its title with its name, for a question */
const titleOf = name => sandboxes.find(s => s.name === name)?.title
const called = name => P9mPanel.nameText(name, titleOf(name), shortName)
const age = iso => {
  const t = Date.parse(iso); if (isNaN(t)) return ''
  // The browser's clock can be a little behind the server's: never show a negative age
  const m = Math.max(0, Math.floor((Date.now() - t) / 60000))
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`
}

// ---------- sleep countdown ----------
// The server says how much time is left (stops_in, deep_sleep_in: seconds by its own clock). Count down
// from when that answer arrived, so a browser clock that is ahead or behind does not shift the countdown.
function onLocalClock(s) {
  const at = secs => secs == null ? null : new Date(Date.now() + secs * 1000).toISOString()
  const { stops_in, deep_sleep_in, ...rest } = s
  return {
    ...rest,
    ...(s.starter_stack ? { starter_stack: { ...s.starter_stack, began: Date.now() - s.starter_stack.for_s * 1000 } } : {}),
    stops_at: stops_in !== undefined ? at(stops_in) : s.stops_at,
    deep_sleep_at: deep_sleep_in !== undefined ? at(deep_sleep_in) : s.deep_sleep_at,
  }
}

// Compact variants for the table.
function sleepCell(s) {
  if (s.idle_timeout === 'off') return '<span class="muted">never</span>'
  if (s.status !== 'running') return '<span class="muted">—</span>'
  // going_to_sleep: its session has run out, Sablier stops it within a few minutes
  return s.stops_at ? countdown(s.stops_at) : s.going_to_sleep ? '<span class="muted">going to sleep…</span>' : '<span class="muted">not counting yet</span>'
}

// Update countdown text in place every second (no panel re-render).
setInterval(() => {
  for (const el of document.querySelectorAll('[data-until]')) el.textContent = remaining(el.dataset.until)
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = P9mPanel.elapsed(Number(el.dataset.since))
}, 1000)

// ---------- sorting ----------
// Each table's sort ({ key, desc }, P9mPanel.nextSort), remembered in this browser
const SORT_KEY = 'p9m.sorts'
const sorts = (() => { try { return JSON.parse(localStorage.getItem(SORT_KEY)) || {} } catch { return {} } })()
// What draws a view's tables again from what was last loaded, without asking the server
let redraw = () => {}
/** A table drawn again gets a new head and new rows: the focus goes back to the sort button or the sandbox that had it. */
function keepingSortFocus(draw) {
  const { sort, sortKey, open, pick, pickAll, archivePick } = document.activeElement?.dataset ?? {}
  P9mMore.draw(document, () => {
    draw()
    if (open) rowLink(open)?.focus({ preventScroll: true })
    if (pick) [...document.querySelectorAll('[data-pick]')].find(b => b.dataset.pick === pick)?.focus({ preventScroll: true })
    if (archivePick) [...document.querySelectorAll('[data-archive-pick]')].find(b => b.dataset.archivePick === archivePick)?.focus({ preventScroll: true })
    if (pickAll !== undefined) $('[data-pick-all]')?.focus({ preventScroll: true })
    if (sort) [...document.querySelectorAll('[data-sort]')].find(b => b.dataset.sort === sort && b.dataset.sortKey === sortKey)?.focus({ preventScroll: true })
  })
}
/** A long list's rows (ui/more.js): this element holds them */
function moreOf(el, key, what) { Object.assign(el.dataset, { more: key, moreWhat: what }) }
document.addEventListener('click', e => {
  const b = e.target.closest('[data-sort]'); if (!b) return
  const { sort: table, sortKey } = b.dataset
  const next = P9mPanel.nextSort(sorts[table], sortKey, b.hasAttribute('data-sort-desc'))
  if (next) sorts[table] = next
  else delete sorts[table]
  P9mMore.reset(table)
  try { localStorage.setItem(SORT_KEY, JSON.stringify(sorts)) } catch { /* no storage: remembered for this page only */ }
  redraw()
})

// ---------- sandboxes ----------
let sandboxes = [], listLoaded = false
let selected = null
// The sandbox whose page was open last: its row is shown after Back
let openedLast = null
// Being created from this page: name → when it was asked for (ms), for its stopwatch
const pending = new Map()
// The names the list had when each still unnamed one was asked for: its row is one of those that came since
const before = new Map()
let renderedName = null, renderedJSON = null, renderedTimes = {}

function filtered() {
  // An admin's /sandboxes response includes everyone's sandboxes; "My
  // sandboxes" must only ever show the admin's own, or they could act on
  // someone else's sandbox believing it is theirs.
  const list = view === 'mine' && isAdmin ? sandboxes.filter(s => s.owner === document.body.dataset.sub) : sandboxes
  if (view !== 'mine' && view !== 'all') return list
  const text = $('[data-filter-text]').value
  const status = $('[data-filter-status]').value
  return list.filter(s => P9mPanel.matchesFilter(s, text) && (!status || (s.status === 'created' ? 'exited' : s.status) === status))
}

const rowLink = name => [...document.querySelectorAll('[data-rows] [data-open]')].find(a => a.dataset.open === name)
// drawPicked after it: which rows are behind More is known only then
function renderRows() { keepingSortFocus(drawRows); drawPicked() }
function drawRows() {
  const cols = P9mPanel.sandboxColumns(view, shortName)
  // A column the Simple view hides does not sort there: the order would have no visible reason
  const hidden = simpleView() && cols.find(c => c.label === sorts[view]?.key)?.cls?.includes('adv')
  const sort = hidden ? null : sorts[view]
  $('[data-head]').innerHTML = P9mPanel.headRow(view, cols, sort).replace('<tr>', '<tr><th class="pick"><label><input type="checkbox" data-pick-all aria-label="Select all sandboxes shown"></label></th>')
  const sorted = P9mPanel.sortRows(filtered(), cols, sort)
  // Being created from this page: on top of a sorted list
  const rows = sort ? [...sorted.filter(s => pending.has(s.name)), ...sorted.filter(s => !pending.has(s.name))] : [...sorted]
  const filtering = !!($('[data-filter-text]')?.value.trim() || $('[data-filter-status]')?.value)
  for (const name of P9mPanel.pendingRows(sandboxes, pending, before, me)) rows.unshift({ name, status: 'creating', runtime: '', template: '', created_at: '' })
  // One that left the list, or that the filter hides, is not selected any more: nothing happens to what is not seen
  for (const name of ticked) if (!sorted.some(s => s.name === name)) ticked.delete(name)
  moreOf($('[data-rows]'), view, 'sandboxes')
  $('[data-rows]').innerHTML = rows.length ? rows.map(s => `
    <tr data-name="${esc(s.name)}"${pending.has(s.name) || busy.has(s.name) || ticked.has(s.name) || s.name === openedLast || P9mPanel.mustShow(s) ? ' data-keep' : ''}>
      <td class="pick"><label><input type="checkbox" data-pick="${esc(s.name)}" aria-label="Select ${esc(P9mPanel.nameText(s.name, s.title, shortName))}"${ticked.has(s.name) ? ' checked' : ''}${s.status === 'creating' || busy.has(s.name) ? ' disabled' : ''}></label></td>
      <td><a href="${esc(P9mDetails.address(location.pathname, s.name))}" data-open="${esc(s.name)}"><strong>${P9mPanel.nameHtml(s.name, s.title, shortName)}</strong></a></td>
      ${view === 'all' ? `<td>${esc(s.owner === 'admin' ? 'admin API' : s.owner)}</td>` : ''}
      <td>${busy.has(s.name)
        ? `<span class="status starting">${waking.has(s.name) ? P9mPanel.wakingHtml(waking.get(s.name).from, waking.get(s.name).since) : esc(ACTIONS[busy.get(s.name)].row)}</span>`
        : `<span class="status ${esc(statusClass(s))}">${esc(s.start_error ? 'failed to start' : statusLabel(s.status))}</span>${pending.has(s.name) ? ` ${P9mPanel.stopwatch(pending.get(s.name))}` : ''}`}${s.apps_stale ? (s.starting ? ` <span class="muted" title="${esc(P9mPanel.STARTING_APPS)}">⏳</span><span class="sr-only">${esc(P9mPanel.STARTING_APPS)}</span>`
          : ` <span class="warn" title="${esc(P9mPanel.STALE_APPS)}">⚠</span><span class="sr-only">${esc(P9mPanel.STALE_APPS)}</span>`) : ''}${s.locked ? ` ${P9mPanel.lockMark(s)}` : ''}${P9mPanel.movedMark(s)}${P9mPanel.backupMark(s)}${P9mEgress.waitingMark(s)}</td>
      <td>${sleepCell(s)}</td>
      <td class="adv">${deepSleepCell(s)}</td>
      <td class="adv">${usageCell(s)}</td>
      <td>${diskCell(s)}</td>
      <td class="adv">${esc([s.runtime, s.template].filter(Boolean).join(' · '))}${s.compose === 'edited' ? ' <span class="muted">(edited)</span>' : ''}</td>
      <td>${esc(age(s.created_at))}</td>
    </tr>`).join('') : `<tr><td class="muted" colspan="${cols.length + 1}">${filtering ? 'No sandbox matches the filter.' : 'No sandboxes yet — create one.'}</td></tr>`
}

// ---------- several sandboxes at once: ticked in the list ----------
const ticked = new Set()
// The boxes of the rows that are shown: those behind More are not ticked by the head's
const pickBoxes = () => [...document.querySelectorAll('[data-pick]')].filter(b => !b.disabled && (b.checked || !b.closest('tr').hidden))
const pickedRows = () => sandboxes.filter(s => ticked.has(s.name))
/** The head's box and the buttons beside New sandbox: how many each is for */
function drawPicked() {
  const boxes = pickBoxes(), all = $('[data-pick-all]')
  if (all) { all.checked = boxes.length > 0 && boxes.every(b => b.checked); all.indeterminate = !all.checked && ticked.size > 0; all.disabled = !boxes.length }
  const bar = $('[data-picked]'); if (!bar) return
  bar.hidden = !ticked.size
  bar.querySelector('[data-picked-count]').textContent = `${ticked.size} selected`
  const rows = pickedRows()
  for (const b of bar.querySelectorAll('[data-group]')) {
    const n = P9mPanel.groupOf(b.dataset.group, rows, busy).length
    b.disabled = !n
    b.textContent = `${ACTIONS[b.dataset.group].label}${n && n < ticked.size ? ` (${n})` : ''}`
  }
}
const groupSays = text => { const p = $('[data-picked-result]'); p.textContent = text; p.hidden = !text }
const GROUP_DONE = { start: 'woken', stop: 'put to sleep', 'deep-sleep': 'put into deep sleep', delete: 'archived' }
// So many calls at once: a whole list must not start, stop or copy everything on the server together
const AT_ONCE = 3
/** Sandboxes ticked and still waiting for their turn: they are lost when this page is left */
let waitingTurn = 0
async function groupAct(action) {
  let names = P9mPanel.groupOf(action, pickedRows(), busy)
  if (!names.length) return
  if (action === 'delete') {
    const one = names.length === 1
    if (!await confirmDialog(`Archive ${one ? called(names[0]) : `these ${names.length} sandboxes: ${names.map(called).join(', ')}`}? ${one ? 'It disappears' : 'They disappear'} from the list; configuration and data are ${P9mPanel.keptAs(document.body.dataset.archiveDays)}.`, 'Archive')) return
    // The list went on while the question was open: never more than what it named
    const now = P9mPanel.groupOf(action, sandboxes, busy)
    names = names.filter(n => now.includes(n))
  }
  groupSays('')
  for (const name of names) busy.set(name, action)
  const queue = [...names], failed = []
  waitingTurn += queue.length
  renderRows()
  const one = async () => {
    for (let name; (name = queue.shift());) {
      waitingTurn--
      // Signed out meanwhile: the sign-in page is on its way
      if (window.p9mSignedOut) continue
      if (action === 'start') { const s = sandboxes.find(x => x.name === name); waking.set(name, { since: Date.now(), from: { status: s?.status, wake_s: s?.wake_s } }) }
      const url = `/sandboxes/${encodeURIComponent(name)}`
      try {
        await (action === 'delete' ? api(url, { method: 'DELETE' }) : api(`${url}/${action}`, { method: 'POST' }))
        ticked.delete(name)
      } catch (e) { failed.push({ name: shortName(name), message: e.message }) }
      busy.delete(name); waking.delete(name)
      // The list says how it is now, also while the others are still on their way; so does its own page, if it is open
      await loadList()
      if (selected === name && sandboxes.some(s => s.name === name)) { renderedJSON = null; await showPanel(name) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, names.length) }, one))
  // What failed stays ticked, to try again
  groupSays(P9mPanel.groupResult(GROUP_DONE[action], names.length - failed.length, failed))
}
function initPicked() {
  if (!$('[data-picked]')) return
  const list = $('[data-list]')
  list.addEventListener('change', e => {
    const box = e.target
    if (box.dataset.pick) ticked[box.checked ? 'add' : 'delete'](box.dataset.pick)
    else if ('pickAll' in box.dataset) {
      if (box.checked) for (const b of pickBoxes()) ticked.add(b.dataset.pick)
      else ticked.clear()
    } else return
    groupSays('')
    renderRows()
  })
  list.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return
    if (b.dataset.group) void groupAct(b.dataset.group)
    if ('pickedNone' in b.dataset) { ticked.clear(); renderRows(); $('[data-pick-all]').focus() }
  })
}

async function loadQuota() {
  if (view !== 'mine') return
  try {
    const me = await api('/me')
    meInfo = me
    showResourceHint()
    const el = $('[data-quota]')
    if (me.quota === null) { el.textContent = ''; $('[data-new]').disabled = false; return }
    // Running and asleep sandboxes hold a slot; deep sleep frees it
    // The quota counts running sandboxes; asleep and deep-sleeping ones are free
    const line = P9mPanel.quotaLine(me)
    el.textContent = line.text
    el.title = line.title
    // The server limit (SANDBOX_MAX_TOTAL) can stop a user under their own quota
    if (me.server_full) { $('[data-new]').disabled = true; $('[data-new]').title = 'The server is full: ask the administrator'; return }
    // Above the guarantee the server decides whether there is room; the button stops only at the maximum (SANDBOX_QUOTA_MAX)
    const atMax = me.max_running !== null && me.sandbox_count >= me.max_running
    $('[data-new]').disabled = atMax
    $('[data-new]').title = atMax ? 'Running limit reached: put a sandbox to sleep first' : ''
  } catch (e) { if (e.message !== 'signed out') console.error(e) }
}

// ---------- overview ----------
let overview = null
// Removed sandboxes' names (admin): asked for when the page opens and after one is freed, not with every refresh
let removedNames = []
async function loadNames() {
  try { removedNames = (await api('/names')).names; renderOverview() } catch (e) { if (e.message !== 'signed out') console.error(e) }
}
const renderOverview = () => keepingSortFocus(() => {
  if (!overview) return
  const { sum, list, users } = overview
  $('[data-overview]').innerHTML = P9mPanel.overviewHtml(sum, list, { isAdmin, shortName, sorts }) + P9mPanel.usersTable(users, undefined, sorts['ov-users']) + P9mPanel.removedNamesBox(removedNames, undefined, sorts['ov-names'])
})
async function loadOverview() {
  try {
    const [sum, list, users] = await Promise.all([api('/sandboxes/summary'), api('/sandboxes'), isAdmin ? api('/users').then(r => r.users).catch(() => []) : []])
    // The admin's /sandboxes is everyone's: the server view; a user's is their own
    $('[data-ov-scope]').textContent = isAdmin ? 'the whole server' : 'your sandboxes'
    overview = { sum, list, users }
    renderOverview()
  } catch (e) { if (e.message !== 'signed out') $('[data-overview]').innerHTML = `<p class="error">${esc(e.message)}</p>` }
}
function initOverview() {
  redraw = renderOverview
  loadOverview()
  if (isAdmin) loadNames()
  // Above the Users table: everyone's sessions end, this one too, so on to the sign-in page
  $('[data-overview]').addEventListener('click', async e => {
    const b = e.target.closest('[data-sign-out-all]'); if (!b) return
    if (!await confirmDialog('Everyone is signed out of Purgatorium, the Hub and the apps, you too. Access tokens keep working: revoke those under Access tokens. Terminals already open stay open until they are closed.', 'Sign everyone out')) return
    try { await api('/users/sign-out-all', { method: 'POST' }); location.href = '/login' } catch (err) { if (err.message !== 'signed out') alert(err.message) }
  })
  // Users table: forget a row (asked first; the account and its sandboxes stay)
  $('[data-overview]').addEventListener('click', async e => {
    const b = e.target.closest('[data-user-delete]'); if (!b) return
    if (!await confirmDialog(`Forget the stats of ${b.dataset.userDelete}? The account and its sandboxes stay.`, 'Delete')) return
    try { await api(`/users/${encodeURIComponent(b.dataset.userDelete)}`, { method: 'DELETE' }); loadOverview() } catch (err) { if (err.message !== 'signed out') console.error(err) }
  })
  $('[data-overview]').addEventListener('click', async e => {
    const b = e.target.closest('[data-name-free]'); if (!b) return
    const name = b.dataset.nameFree
    if (!await confirmDialog(`Free the name ${name}? The images pushed to the registry under it are deleted, for good, and then anybody may make a sandbox of that name.`, 'Delete images and free')) return
    try { await api(`/names/${encodeURIComponent(name)}`, { method: 'DELETE' }) } catch (err) { if (err.message !== 'signed out') alert(err.message) }
    loadNames()
  })
  setInterval(() => { if (!document.hidden) loadOverview() }, 10_000)
  initHubFeed()
}

// The admin's Hub feed link: a new one each time (only its hash is kept), the old one stops working
function initHubFeed() {
  const feed = document.getElementById('hub-feed')
  if (!feed || document.body.dataset.role !== 'admin') return
  feed.hidden = false
  const out = document.getElementById('hub-feed-url')
  document.getElementById('hub-feed-new').onclick = async () => {
    const res = await fetch('/hub/feed-key', { method: 'POST' })
    if (res.status === 404) { out.textContent = 'The Hub is off (HUB_ENABLED=true turns it on).'; return }
    if (!res.ok) { out.textContent = `Could not create it (${res.status})`; return }
    out.textContent = (await res.json()).url
  }
}

async function loadList() {
  try {
    sandboxes = (await api('/sandboxes')).map(onLocalClock)
    listLoaded = true
    // A sandbox that is gone has nothing left to save
    for (const name of portsDraft.keys()) if (!sandboxes.some(s => s.name === name)) portsDraft.delete(name)
    void egressNotices(sandboxes)
    // Listed while still being created (creating): its stopwatch runs on until the create answers
    for (const s of sandboxes) if (s.status !== 'creating') pending.delete(s.name)
    renderRows()
    loadQuota()
  } catch (e) { if (e.message !== 'signed out') console.error(e) }
}

// ---------- panel tabs ----------
// ---------- light / dark (topbar, every page): the account's choice; until it makes one, the device's ----------
for (const b of document.querySelectorAll('[data-theme-toggle]')) b.addEventListener('click', () => {
  const root = document.documentElement
  const now = root.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
  const theme = now === 'light' ? 'dark' : 'light'
  root.dataset.theme = theme
  api('/me/theme', { method: 'PUT', body: JSON.stringify({ theme }) }).catch(() => {})
})

// ---------- the Simple | Advanced switch (topbar, every page) ----------
for (const b of document.querySelectorAll('[data-mode-set]')) b.addEventListener('click', async () => {
  const mode = b.dataset.modeSet
  if (mode === document.body.dataset.mode) return
  try { await api('/me/view', { method: 'PUT', body: JSON.stringify({ view: mode }) }) } catch { return }
  document.body.dataset.mode = mode
  for (const o of document.querySelectorAll('[data-mode-set]')) o.setAttribute('aria-pressed', String(o.dataset.modeSet === mode))
  // On a page Simple hides (Overview, Access tokens, SSH keys): to My area's sandboxes
  if (document.querySelector('nav a.active.adv')) { location.href = '/'; return }
  if (selected) { renderedJSON = null; void showPanel(selected) }
})

const TAB_KEY = 'p9m.panelTab'
let panelTab = (() => { try { return localStorage.getItem(TAB_KEY) || 'apps' } catch { return 'apps' } })()
function selectTab(tab, focus = false) {
  if (!P9mPanel.TABS.some(([id]) => id === tab)) tab = 'apps'
  panelTab = tab
  try { localStorage.setItem(TAB_KEY, tab) } catch { /* no storage: remembered for this page only */ }
  const panel = $('[data-panel]')
  for (const t of panel.querySelectorAll('[role="tab"]')) {
    const on = t.dataset.tab === tab
    t.setAttribute('aria-selected', String(on)); t.tabIndex = on ? 0 : -1
    if (on && focus) t.focus()
  }
  for (const p of panel.querySelectorAll('[role="tabpanel"]')) p.hidden = p.dataset.tabpanel !== tab
  // Beside it, not what the tab shows itself
  const side = panel.querySelector('.details-side')
  if (side) { for (const b of side.children) b.hidden = b.dataset.side === tab; side.hidden = [...side.children].every(b => b.hidden) }
  if (tab === 'registry' && selected) void loadRegistry(selected)
  if (tab === 'containers' && selected) void loadContainers(selected)
  if (tab === 'files' && selected) void loadFiles(selected)
  if (tab === 'settings' && selected) { void loadBackups(selected); void loadActivity(selected) }
  if (tab === 'egress' && selected) void loadEgress(selected)
  if (tab === 'keys' && selected) void loadKeys(selected)
}

// Just woken, the sandbox's own Docker does not answer for a few seconds: say so and ask again, while the box is shown
const DOCKER_STARTING = '<p class="muted">Docker is starting in the sandbox…</p>'
function whenDockerStarts(e, box, again) {
  if (e.body?.reason !== 'docker_starting') return false
  box.innerHTML = DOCKER_STARTING
  setTimeout(() => { if (box.isConnected) again() }, 2000)
  return true
}

// The Containers tab: the containers in the sandbox's own Docker, each running one with a terminal
async function loadContainers(name) {
  const box = $('[data-panel] [data-containers]')
  if (!box) return
  try {
    const data = await api(`/sandboxes/${encodeURIComponent(name)}/containers`)
    if (selected === name && box.isConnected) P9mMore.draw(document, () => { box.innerHTML = P9mPanel.containersTable(data) })
  } catch (e) {
    if (!box.isConnected || whenDockerStarts(e, box, () => loadContainers(name))) return
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`
  }
}

// A VM sandbox (no Docker) as the list knows it: its Files have no Volumes
const dockerOf = name => sandboxes.find(s => s.name === name)?.docker !== false

// A VM sandbox's Ports editor (GET/PUT /sandboxes/:name/ports). What is typed and not saved yet is kept as a draft, so
// a refresh of the details (which renders the panel anew) does not lose it
const portsDraft = new Map()
const portsLoaded = new Map() // sandbox → its ports as last read or saved: a draft equal to them is none
const portRows = form => [...form.querySelectorAll('[data-ports-row]')].map(tr => Object.fromEntries(['port', 'name', 'type', 'access', 'allow'].map(k => [k, tr.querySelector(`[name=${k}]`).value])))
async function loadPorts(name) {
  const box = $('[data-panel] [data-ports]')
  if (!box) return
  try {
    const { ports } = await api(`/sandboxes/${encodeURIComponent(name)}/ports`)
    portsLoaded.set(name, ports)
    if (selected === name && box.isConnected) box.innerHTML = P9mPanel.portsEditor(portsDraft.get(name) ?? ports, {})
  } catch (e) { if (box.isConnected) box.innerHTML = `<p class="error">${esc(e.message)}</p>` }
}
function portsChanged(form) {
  if (selected) {
    const rows = portRows(form)
    if (P9mPanel.portsUnchanged(rows, portsLoaded.get(selected) ?? [])) portsDraft.delete(selected)
    else portsDraft.set(selected, rows)
  }
  const status = form.querySelector('[data-ports-status]'); if (status) status.hidden = true
}
async function savePorts(form) {
  const name = selected
  const error = form.querySelector('[data-ports-error]'), status = form.querySelector('[data-ports-status]')
  error.hidden = true; status.hidden = true
  const button = form.querySelector('[data-ports-save]'); button.disabled = true
  try {
    const ports = P9mPanel.portsFromForm(portRows(form))
    const r = await api(`/sandboxes/${encodeURIComponent(name)}/ports`, { method: 'PUT', body: JSON.stringify({ ports }) })
    portsLoaded.set(name, ports)
    portsDraft.delete(name)
    const running = sandboxes.find(s => s.name === name)?.status === 'running'
    status.textContent = running && !r.applied ? 'Saved, but the sandbox did not take them in: restart it to use them.'
      : running ? 'Saved: the links follow in a few seconds.' : 'Saved: they are used when the sandbox wakes.'
    status.hidden = false
    if (selected === name) setTimeout(() => { if (selected === name) void showPanel(name) }, 3000)
  } catch (e) {
    error.textContent = e.message; error.hidden = false
  } finally { button.disabled = false }
}

// The Registry tab: the sandbox's images and their secret-scan results
async function loadRegistry(name) {
  const box = $('[data-panel] [data-registry]')
  if (!box) return
  try {
    const data = await api(`/sandboxes/${encodeURIComponent(name)}/registry`)
    if (selected === name && box.isConnected) P9mMore.draw(document, () => { box.innerHTML = P9mPanel.registryTable(data, shortName(name)) })
  } catch (e) { if (box.isConnected) box.innerHTML = `<p class="error">${esc(e.message)}</p>` }
}
async function deleteVersion(b) {
  const name = selected
  const { deleteApp: app, deleteDigest: digest } = b.dataset
  if (!name || !await confirmDialog(`Delete ${app} (${digest.slice(7, 19)}) from the registry?`, 'Delete')) return
  try { await api(`/sandboxes/${encodeURIComponent(name)}/registry/${encodeURIComponent(app)}/${encodeURIComponent(digest)}`, { method: 'DELETE' }); await loadRegistry(name) }
  catch (e) { actError(e.message) }
}

// ---------- the Details tab's Backups (only while backups are on on the server): read and changed through the API ----------
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const backupsShown = new Map() // sandbox → its Backups as last rendered, shown at once when the panel is rendered again
let backupsAsked = 0, backupsRendered = 0
/** note: what was just done, said once it is shown. An open form is left alone, so the 5 s refresh loses nothing typed */
async function loadBackups(name, note) {
  const box = $('[data-panel] [data-backups]')
  if (!box) return
  if (!box.querySelector('.bk-box') && backupsShown.has(name)) P9mMore.draw(document, () => { box.innerHTML = backupsShown.get(name) })
  const inUse = () => !note && box.querySelector('details[open]')
  if (inUse()) return
  // An answer older than the one last shown (a refresh asked for before a change) would undo it, and its note
  const asked = ++backupsAsked
  try {
    const d = await api(`/sandboxes/${encodeURIComponent(name)}/backups`)
    if (selected !== name || !box.isConnected || inUse() || asked < backupsRendered) return
    backupsRendered = asked
    const html = P9mPanel.backupsSection(d, { isAdmin, shortName, name, zone })
    if (note || html !== backupsShown.get(name) || !box.querySelector('.bk-box')) P9mMore.draw(document, () => { box.innerHTML = html })
    backupsShown.set(name, html)
    if (note) backupNote(note, false)
  } catch (e) { if (e.message !== 'signed out' && box.isConnected) box.innerHTML = `<h3>Backups</h3><p class="error">${esc(e.message)}</p>` }
}
function backupNote(text, refused) {
  const el = $('[data-panel] [data-backup-note]')
  if (!el) return
  el.textContent = text
  el.className = refused ? 'error' : 'muted'
  el.hidden = false
}
/** A change: the section's controls off while it is asked; a refusal says why (the owner's permission: the page to send them) */
async function changeBackups(path, method, body, done) {
  const name = selected
  const box = $('[data-panel] [data-backups]')
  if (!name || !box) return
  const controls = [...box.querySelectorAll('button, input, select')]
  for (const el of controls) el.disabled = true
  try {
    const res = await api(`/sandboxes/${encodeURIComponent(name)}/backups${path}`, { method, body: JSON.stringify(body) })
    if (selected === name) await loadBackups(name, done(res))
  } catch (e) {
    for (const el of controls) el.disabled = false
    if (e.message !== 'signed out' && selected === name) backupNote(e.body?.url ? `${e.body.message}: ${e.body.url}` : e.message, true)
  }
}
function submitBackups(form) {
  const short = shortName(selected), field = n => form.querySelector(`[name=${n}]`)?.value ?? ''
  if (form.matches('[data-backup-off]')) return changeBackups('', 'PUT', { enabled: false }, () => 'Backups are off. Those it has are kept.')
  if (form.matches('[data-backup-on]')) {
    const when = form.querySelector('[name=when]:checked')?.value
    const { cron, error } = P9mPanel.backupCron({ when, time: field('time'), day: field('day'), cron: field('cron') })
    if (error) return backupNote(error, true)
    return changeBackups('', 'PUT', { enabled: true, cron, time_zone: zone }, () => 'Backups are on.')
  }
  const path = `/${encodeURIComponent(form.dataset.backupRestore)}/restore`
  if (form.dataset.how === 'new') return changeBackups(path, 'POST', { as_new: true }, res => `The new sandbox ${shortName(res.name)} will be made from the backup.`)
  return changeBackups(path, 'POST', { in_place: true, confirm: field('confirm') }, () => `${short} will be restored.`)
}

// ---------- the Details tab's Activity (the admin's): the sandbox's latest audit events ----------
const activityShown = new Map() // sandbox → its events as last read, shown at once when the panel is rendered again
// The sandbox read since its panel opened (each read is itself recorded, so once), and that read's error: kept, with a
// Retry, until the panel closes; the panel's refresh does not ask again by itself
let activityRead = null, activityFailed = null
async function loadActivity(name) {
  const box = () => selected === name ? $('[data-panel] [data-activity]') : null
  if (!box() || !window.P9mAudit) return
  const read = activityRead === name
  const { show, fetch } = P9mAudit.activityStep({ read, failed: read ? activityFailed : null, cached: activityShown.has(name) })
  if (show === 'events') P9mAudit.fillActivity(box(), activityShown.get(name), name)
  if (show === 'error') P9mAudit.activityError(box(), activityFailed)
  if (!fetch) return
  activityRead = name
  activityFailed = null
  try {
    // More than ten: the admin's own reads of this list are left out of it
    const { events } = await api(`/sandboxes/${encodeURIComponent(name)}/audit?limit=30`)
    activityShown.set(name, events)
    // A read before this one (a Retry while it ran) may have failed since: this one stands
    if (activityRead === name) activityFailed = null
    if (box()) P9mAudit.fillActivity(box(), events, name)
  } catch (e) {
    if (e.message === 'signed out' || activityRead !== name) return
    // Only this section says so: the rest of the panel stays as it is
    activityFailed = e.message
    if (box()) P9mAudit.activityError(box(), e.message)
  }
}
function retryActivity() {
  if (!selected) return
  activityRead = null
  activityFailed = null
  const box = $('[data-panel] [data-activity]')
  if (box) box.replaceChildren(Object.assign(document.createElement('h3'), { textContent: 'Activity' }), Object.assign(document.createElement('p'), { className: 'muted', textContent: 'Loading…' }))
  void loadActivity(selected)
}

// ---------- the Files tab: the sandbox's own files (/root, /home, /srv, /opt) and its apps' volumes ----------
const filesAt = new Map() // sandbox → the folder open in its Files tab ('volumes': their list), kept over the panel's re-renders
const volumesOf = new Map() // sandbox → its volumes, as last listed (which apps use the one open)
let filesListing = null
const filesBase = name => `/sandboxes/${encodeURIComponent(name)}/files`
const IN_VOLUME = /^\/var\/lib\/docker\/volumes\/[^/]+\/_data(\/|$)/
async function listVolumes(name) {
  const d = await api(`/sandboxes/${encodeURIComponent(name)}/volumes`)
  volumesOf.set(name, d.volumes)
  return d
}
async function loadFiles(name, path = filesAt.get(name) || '/root') {
  const box = $('[data-panel] [data-files]')
  if (!box) return
  try {
    if (path === 'volumes') {
      const d = await listVolumes(name)
      if (selected !== name || !box.isConnected) return
      filesAt.set(name, 'volumes')
      box.innerHTML = P9mPanel.volumesView(d, { name, now: Date.now(), roots: filesListing?.roots, docker: dockerOf(name) })
      return
    }
    const [d, volumes] = await Promise.all([api(`${filesBase(name)}?path=${encodeURIComponent(path)}`),
      IN_VOLUME.test(path) ? (volumesOf.get(name) ?? listVolumes(name).then(d => d.volumes, () => [])) : null])
    if (selected !== name || !box.isConnected) return
    filesAt.set(name, d.path); filesListing = d
    const volume = volumes?.find(v => d.path === v.path || d.path.startsWith(`${v.path}/`))
    box.innerHTML = P9mPanel.filesView(d, { name, now: Date.now(), volume, docker: dockerOf(name) })
  } catch (e) {
    // A folder removed meanwhile (or in a terminal): back to /root
    if (path !== '/root' && /^No such|^Not a folder/.test(e.message)) { filesAt.delete(name); return loadFiles(name, '/root') }
    if (!box.isConnected || whenDockerStarts(e, box, () => loadFiles(name, path))) return
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`
  }
}
function filesStatus(text, error = false) {
  const el = $('[data-panel] [data-files-status]'); if (!el) return
  el.hidden = !text; el.textContent = text || ''; el.className = error ? 'error' : 'muted'
}
/** What failed in a sandbox's files: said there, or in an alert when its page (or its Files tab) is gone by now. */
function filesFailed(name, text) {
  if (selected === name && $('[data-panel] [data-files-status]')) filesStatus(text, true)
  else alert(`${shortName(name)}: ${text}`)
}
/** Files picked (a folder's with their webkitRelativePath) as { file, rel }: rel is the path under the folder open. */
const picked = fileList => [...fileList].map(file => ({ file, rel: file.webkitRelativePath || file.name }))

/**
 * Files and folders dropped: a folder with everything in it, its empty folders too. The entries are taken before the
 * first await: the browser empties the DataTransfer once the drop event is over.
 */
async function dropped(dt) {
  const entries = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean)
  if (!entries.length) return { files: picked(dt.files), dirs: [] }
  const files = [], dirs = []
  // readEntries gives a folder's entries a batch at a time, until an empty one
  const readAll = reader => new Promise((resolve, reject) => {
    const out = [], next = () => reader.readEntries(b => { if (!b.length) return resolve(out); out.push(...b); next() }, reject)
    next()
  })
  async function walk(e, rel) {
    if (e.isFile) files.push({ file: await new Promise((resolve, reject) => e.file(resolve, reject)), rel })
    else if (e.isDirectory) { dirs.push(rel); for (const c of await readAll(e.createReader())) await walk(c, `${rel}/${c.name}`) }
  }
  for (const e of entries) await walk(e, e.name)
  return { files, dirs }
}

/** Uploads into the folder open, four at a time; the folders on their paths are made by the server, empty ones here. */
async function uploadFiles({ files, dirs = [] }) {
  const name = selected, dir = filesAt.get(name) || '/root'
  if (!name || (!files.length && !dirs.length)) return
  if (dir === 'volumes') return filesStatus('Open a volume first, then drop the files in it.', true)
  const max = filesListing?.max_upload ?? Infinity, failed = []
  let done = 0, next = 0
  async function one({ file, rel }) {
    if (file.size > max) return failed.push(`${rel}: larger than ${P9mPanel.fmtBytes(max)}`)
    try {
      const res = await fetch(`${filesBase(name)}/content?path=${encodeURIComponent(`${dir}/${rel}`)}`, { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' }, credentials: 'same-origin' })
      if (!res.ok) failed.push(`${rel}: ${(await res.json().catch(() => ({}))).error || `HTTP ${res.status}`}`)
    } catch { failed.push(`${rel}: the upload broke off (too large?)`) }
    done++
    if (selected === name) filesStatus(`Uploading… ${done} of ${files.length}`)
  }
  filesStatus(`Uploading… 0 of ${files.length}`)
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => { while (next < files.length) await one(files[next++]) }))
  for (const d of dirs.filter(d => !files.some(f => f.rel.startsWith(`${d}/`)))) {
    try { await api(`${filesBase(name)}/mkdir`, { method: 'POST', body: JSON.stringify({ path: `${dir}/${d}` }) }) } catch (e) { failed.push(`${d}/: ${e.message}`) }
  }
  if (selected === name) await loadFiles(name, dir)
  if (failed.length) return filesFailed(name, `Not uploaded: ${failed.join('; ')}`)
  const what = files.length === 1 && !dirs.length ? files[0].rel : `${files.length} file${files.length === 1 ? '' : 's'}`
  if (selected === name) filesStatus(`Uploaded ${what}.`)
}
async function deleteFile(path) {
  const name = selected
  if (!name || !await confirmDialog(`Delete ${path}? A folder goes with everything in it.`, 'Delete')) return
  try { await api(`${filesBase(name)}?path=${encodeURIComponent(path)}`, { method: 'DELETE' }); if (selected === name) await loadFiles(name) }
  catch (e) { filesFailed(name, e.message) }
}
async function makeFolder(form) {
  const name = selected, folder = form.folder.value.trim().replace(/^\/+|\/+$/g, '')
  if (!name || !folder) return
  const path = `${filesAt.get(name) || '/root'}/${folder}`
  try { await api(`${filesBase(name)}/mkdir`, { method: 'POST', body: JSON.stringify({ path }) }); if (selected === name) await loadFiles(name, path) }
  catch (e) { filesFailed(name, e.message) }
}

// ---------- host folders (admin): mounting one or taking it away recreates the sandbox container ----------
/** The admin saves a sandbox's app names (no prefix); a refusal shows why, nothing changes */
async function saveAppNames(form) {
  const name = selected
  if (!name) return
  const names = form.querySelector('[name=names]').value.split(',').map(n => n.trim()).filter(Boolean)
  const controls = [...form.querySelectorAll('button, input')]
  for (const el of controls) el.disabled = true
  $('[data-act-error]').hidden = true
  try {
    await api(`/sandboxes/${encodeURIComponent(name)}/app-names`, { method: 'PUT', body: JSON.stringify({ names }) })
    renderedJSON = null
    if (selected === name) await showPanel(name)
  } catch (e) {
    // The field keeps what was typed, to correct it (the error names the entry that may not be granted)
    for (const el of controls) el.disabled = false
    const err = $('[data-act-error]'); if (err && selected === name) { err.textContent = e.message; err.hidden = false }
  }
}

async function changeMount(form, target) {
  const name = selected
  if (!name) return
  const s = sandboxes.find(x => x.name === name)
  const restart = s?.status === 'running' ? 'The sandbox restarts (its apps are unreachable for a few seconds).'
    : s?.status === 'deep_sleep' ? 'It applies when the sandbox wakes.' : 'The sandbox stays asleep.'
  const field = n => form.querySelector(`[name=${n}]`)
  const body = form ? { host: field('host').value.trim(), ...(field('target').value.trim() ? { target: field('target').value.trim() } : {}), readonly: field('readonly').checked } : null
  const q = form ? `Mount ${body.host} into ${shortName(name)}${body.readonly ? ' read-only' : ''}? Its owner gets that host folder as root. ${restart}`
    : `Unmount ${target} from ${shortName(name)}? ${restart}`
  if (!await confirmDialog(q, form ? 'Mount' : 'Unmount')) return
  const section = $('[data-panel] .mounts')
  const controls = section ? [...section.querySelectorAll('button, input')] : []
  for (const el of controls) el.disabled = true
  $('[data-act-error]').hidden = true
  try {
    const url = `/sandboxes/${encodeURIComponent(name)}/mounts`
    if (form) await api(url, { method: 'POST', body: JSON.stringify(body) })
    const done = form ? null : await api(`${url}?target=${encodeURIComponent(target)}`, { method: 'DELETE' })
    renderedJSON = null
    if (selected === name) await showPanel(name)
    // A dialog: the panel's own line would go with its next refresh
    const said = [P9mPanel.alsoUnmounted(done?.also_removed), P9mPanel.nowInDeepSleep(done)].filter(Boolean).join(' ')
    if (said) await confirmDialog(said, 'OK', true)
  } catch (e) {
    // The form keeps what was typed, to correct it (Docker's own words for a host folder it cannot mount)
    for (const el of controls) el.disabled = false
    const err = $('[data-act-error]'); if (err && selected === name) { err.textContent = e.message; err.hidden = false }
  }
}

// ---------- export for coding agents ----------
// A new token for the sandbox as p9m.env text, to the clipboard (or shown to copy by hand without one)
async function copyEnv(name, b = $('[data-panel] [data-act="copy-env"]'), opts = {}) {
  // It may wake the sandbox to make its Portainer token: seconds, not instant
  if (b) { b.disabled = true; b.textContent = 'Preparing…' }
  try {
    const res = await fetch(`/sandboxes/${encodeURIComponent(name)}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ format: 'env', name: opts.name || `copied ${new Date().toISOString().slice(0, 10)}`, expires_in: opts.expires_in || '90d' }) })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
    const text = await res.text()
    const skipped = res.headers.get('X-P9m-Portainer')
    try {
      await navigator.clipboard.writeText(text)
      if (b) { b.textContent = skipped ? 'Copied, without Portainer' : 'Copied'; b.title = skipped || ''; setTimeout(() => { b.textContent = 'Copy as .env' }, skipped ? 4000 : 1500) }
    } catch {
      const dlg = $('[data-env-dialog]'), box = $('[data-env-text]')
      box.value = text; dlg.showModal(); box.select()
    }
  } catch (e) { if (b) b.textContent = 'Copy as .env'; const err = (b && b.closest('dialog') ? $('[data-export-error]') : null) || $('[data-act-error]'); err.textContent = e.message; err.hidden = false } finally { if (b) b.disabled = false }
}
// The window's Options (Advanced): the token's name and expiry, for the zip and Copy as .env
function exportOptions() {
  const form = $('[data-export-form]')
  return { name: form.elements.name.value.trim(), expires_in: form.elements.expires_in.value }
}
function openExportDialog(name) {
  const dlg = $('[data-export-dialog]')
  if (!dlg) return void location.reload()
  dlg.dataset.sandbox = name
  // The line to paste into Claude Code in the project's folder
  const initLine = $('[data-init-cmd]')
  try { initLine.textContent = P9mPanel.initCommand(document.body.dataset.initUrl || location.origin, shortName(name)) } catch { initLine.textContent = '' }
  let ready = false
  try { ready = JSON.parse(renderedJSON || '{}').docker_access?.state === 'ready' } catch { /* not rendered yet */ }
  $('[data-export-needs-certs]').hidden = ready
  $('[data-export-enable]').hidden = ready
  $('[data-export-plain]').hidden = ready
  $('[data-export-download]').hidden = !ready
  $('[data-export-error]').hidden = true
  $('[data-export-progress]').hidden = true
  // Nobody gets in without a certificate: the other ways would lead a machine that has none nowhere
  const strict = 'strict' in document.body.dataset
  for (const way of dlg.querySelectorAll('[data-way]')) way.hidden = (way.dataset.way === 'strict') !== strict
  dlg.querySelector('.export-options').hidden = strict
  $('[data-project-commands]').hidden = true
  if (strict) for (const what of ['needs-certs', 'enable', 'plain', 'download']) $(`[data-export-${what}]`).hidden = true
  dlg.showModal()
}
async function projectCommand(b) {
  const err = $('[data-export-error]'), dlg = $('[data-export-dialog]'), sandbox = dlg.dataset.sandbox
  // Another sandbox's window may be open by the time it answers
  const here = () => dlg.dataset.sandbox === sandbox
  b.disabled = true; err.hidden = true
  try {
    const { command, windows } = await api(`/sandboxes/${encodeURIComponent(sandbox)}/project-command`, { method: 'POST' })
    if (!here()) return
    $('[data-project-sh]').textContent = command
    $('[data-project-windows]').textContent = windows
    $('[data-project-commands]').hidden = false
  } catch (e) { if (here()) { err.textContent = e.message; err.hidden = false } } finally { b.disabled = false }
}
function initExportDialog() {
  const form = $('[data-export-form]')
  if (!form) return
  form.addEventListener('click', async ev => {
    const env = ev.target.closest('[data-copy-env]')
    if (env) return void copyEnv($('[data-export-dialog]').dataset.sandbox, env, exportOptions())
    const project = ev.target.closest('[data-project-command]')
    if (project) return void projectCommand(project)
    const copy = ev.target.closest('[data-copy-from]')
    if (copy) {
      const el = copy.closest('.copy-line')?.querySelector(copy.dataset.copyFrom)
      if (!el?.textContent) return
      try { await navigator.clipboard.writeText(el.textContent); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy' }, 1500) }
      catch { const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r) }
      return
    }
  })
  form.addEventListener('submit', async ev => {
    const how = ev.submitter?.value
    if (!['download', 'plain', 'enable'].includes(how)) return
    ev.preventDefault()
    const dlg = $('[data-export-dialog]'), name = dlg.dataset.sandbox, btn = ev.submitter
    const progress = $('[data-export-progress]')
    for (const b of form.querySelectorAll('button')) b.disabled = true
    try {
      if (how === 'enable') {
        progress.textContent = 'Enabling Docker access: the sandbox restarts…'; progress.hidden = false
        await api(`/sandboxes/${encodeURIComponent(name)}/docker-keys`, { method: 'POST' })
        renderedJSON = null; void showPanel(name)
      }
      const { no_docker, ...fields } = Object.fromEntries(new FormData(form))
      const body = { ...fields, docker: how !== 'plain' && !no_docker }
      const res = await fetch(`/sandboxes/${encodeURIComponent(name)}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await res.blob())
      a.download = `p9m-${shortName(name)}.zip`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
      dlg.close(); form.reset()
    } catch (e) { const err = $('[data-export-error]'); err.textContent = e.message; err.hidden = false } finally { progress.hidden = true; for (const b of form.querySelectorAll('button')) b.disabled = false; void btn }
  })
}
async function copyText(b) {
  try {
    await navigator.clipboard.writeText(b.dataset.copyText)
    b.dataset.label ??= b.textContent
    b.textContent = 'Copied'; clearTimeout(b._copied); b._copied = setTimeout(() => { b.textContent = b.dataset.label }, 1500)
  } catch {
    // No clipboard (plain HTTP): select the text next to the button for Ctrl+C
    const el = b.parentElement.querySelector('.tcp, [data-secret]:not([hidden])')
    if (el) { const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r) }
  }
}

/** An action's error, on the page it was asked on; that page may be gone by now. */
function actError(text) {
  const err = $('[data-act-error]')
  if (err) { err.textContent = text; err.hidden = false }
}

// The details page in place of the list (ui/details.js keeps the address), and the breadcrumb's last part: the sandbox shown
function setCrumb(name, title = titleOf(name)) {
  const crumbs = $('[data-crumbs]'); if (!crumbs) return
  for (const el of crumbs.querySelectorAll('[data-crumb-name], [data-crumb-sep]')) el.remove()
  if (name) crumbs.insertAdjacentHTML('beforeend', `<span data-crumb-sep> › </span><span data-crumb-name aria-current="page">${esc(P9mPanel.nameText(name, title, shortName))}</span>`)
}
const listTitle = document.title
/** Draws the page's content; the heading or the tab that had the focus gets it back. */
function drawPanel(html) {
  const panel = $('[data-panel]')
  const id = panel.contains(document.activeElement) ? document.activeElement.id : ''
  P9mMore.draw(document, () => {
    panel.innerHTML = html
    if (id) document.getElementById(id)?.focus({ preventScroll: true })
  })
}
function forgetPanel() {
  selected = null
  activityRead = null
  activityFailed = null
  renderedName = null
  renderedJSON = null
}
function showGone(name, text) {
  forgetPanel()
  drawPanel(P9mPanel.gonePanel(name, text, { shortName }))
}
/** The page of a sandbox. One not in the list: said so, the same for a name that does not exist and another user's. */
function showDetails(name) {
  forgetPanel()
  openedLast = name
  // Another page: its lists start from the top
  P9mMore.forget(key => key.startsWith('panel '))
  $('[data-list]').hidden = true
  $('[data-details]').hidden = false
  setCrumb(name)
  document.title = `${called(name)} · ${listTitle}`
  let drawn
  // Opened by its address: the list is on its way (initSandboxes shows it then)
  if (!firstList) drawPanel(P9mPanel.loadingPanel({ name, status: '' }, { shortName }))
  else if (listLoaded && P9mPanel.vanished(name, sandboxes, pending)) showGone(name, `${shortName(name)} is not in this list: it may be archived.`)
  else if (view === 'mine' && isAdmin && !pending.has(name) && sandboxes.some(s => s.name === name && s.owner !== me)) {
    // Another user's, by a link: its page is under All sandboxes
    drawPanel(P9mPanel.loadingPanel({ name, status: '' }, { shortName }))
    location.replace(P9mDetails.address('/admin', name))
  } else { selected = name; drawn = showPanel(name) }
  // Not away from a search begun while the list was loading
  if (document.activeElement !== $('[data-filter-text]')) document.getElementById('details-title')?.focus({ preventScroll: true })
  return drawn
}
function hideDetails(name) {
  forgetPanel()
  $('[data-details]').hidden = true
  $('[data-panel]').innerHTML = ''
  $('[data-list]').hidden = false
  setCrumb(null)
  document.title = listTitle
  renderRows()
  // Back to its row; the search keeps the focus when Enter in it led here
  if (document.activeElement !== $('[data-filter-text]')) (rowLink(name) ?? $('[data-title]')).focus({ preventScroll: true })
}
const typedInDetails = () => P9mPanel.hasTyped($('[data-panel]').querySelectorAll('input, textarea'))
/** Whether the details may go: the browser's Back closes an open dialog first; what was typed is not lost without asking. */
async function mayLeaveDetails() {
  const open = [...document.querySelectorAll('dialog[open]')]
  if (open.length) { for (const d of open) d.close(); return false }
  if (!typedInDetails()) return true
  return confirmDialog('Leave this page? What you typed in it is not saved.', 'Leave')
}
const details = P9mDetails.pages({ win: window, show: showDetails, hide: hideDetails, mayLeave: mayLeaveDetails })
let firstList = false // the list's first answer is here (or its error)
/** To a sandbox's page; on it already, only what it shows is read again. */
async function openDetails(name) {
  if (details.shown() !== name) return details.open(name)
  selected = name
  await showPanel(name)
  return details.shown() === name
}

/** Reads the shown sandbox again and draws what changed. Its page left meanwhile: nothing (openDetails goes to one). */
async function showPanel(name) {
  if (selected !== name) return
  const panel = $('[data-panel]')
  if (pending.has(name)) { drawPanel(P9mPanel.creatingPanel(name, pending.get(name), { shortName })); renderedName = name; renderedJSON = null; return }
  // Another sandbox than the one shown: its name and status at once, never the previous one's details while its load
  if (renderedName !== name) {
    drawPanel(P9mPanel.loadingPanel(sandboxes.find(s => s.name === name) ?? { name, status: '' }, { shortName }))
    renderedName = name
    renderedJSON = null
  }
  let s
  try { s = await api(`/sandboxes/${encodeURIComponent(name)}`) } catch (e) {
    if (selected === name) { drawPanel(P9mPanel.gonePanel(name, e.message, { shortName })); renderedJSON = null }
    return
  }
  if (selected !== name) return
  // Re-render only when something else changed than what changes on every poll (P9mPanel.panelKey)
  const sJSON = P9mPanel.panelKey(s)
  s = onLocalClock(s)
  const times = { stops_at: s.stops_at, deep_sleep_at: s.deep_sleep_at }
  if (renderedName === name && renderedJSON === sJSON) {
    // Its countdowns move to the new times in place (the second tick counts from there)
    for (const el of panel.querySelectorAll('[data-until]')) {
      if (renderedTimes.stops_at && el.dataset.until === renderedTimes.stops_at) el.dataset.until = times.stops_at
      else if (renderedTimes.deep_sleep_at && el.dataset.until === renderedTimes.deep_sleep_at) el.dataset.until = times.deep_sleep_at
    }
    renderedTimes = times
    // Only the use changed: update just its meters (the tab's and those beside it)
    for (const cell of panel.querySelectorAll('[data-resources]')) cell.innerHTML = P9mPanel.resourcesTable(s)
    if (panelTab === 'settings') void loadBackups(name)
    if (panelTab === 'egress') void loadEgress(name)
    return
  }
  renderedName = name
  renderedJSON = sJSON
  renderedTimes = times
  // Renamed meanwhile, or opened before the list was there
  setCrumb(name, s.title)
  document.title = `${P9mPanel.nameText(name, s.title, shortName)} · ${listTitle}`
  drawPanel(P9mPanel.renderPanel(s, { isAdmin, me, shortName, tab: panelTab, protocol: document.body.dataset.appProtocol || location.protocol, simple: simpleView(), docker: s.docker !== false, apps: s.app_source }))
  if (s.app_source === 'declared') void loadPorts(name)
  if (panelTab === 'registry') void loadRegistry(name)
  if (panelTab === 'containers') void loadContainers(name)
  if (panelTab === 'files') void loadFiles(name)
  if (panelTab === 'settings') { void loadBackups(name); void loadActivity(name) }
  if (panelTab === 'egress') void loadEgress(name)
  if (panelTab === 'keys') void loadKeys(name)
  if (busy.has(name)) markBusy(panel, busy.get(name), name)
}

// The lifecycle actions, in the words of the lifecycle: sleep, deep sleep, wake, archive.
// "busy" and "status" are shown while the call runs, which can take a while (archiving: minutes).
const ACTIONS = {
  stop: { label: 'Sleep', busy: 'Going to sleep…', status: 'going to sleep…', row: 'going to sleep…' },
  'deep-sleep': { label: 'Deep sleep', busy: 'Going into deep sleep…', status: 'going into deep sleep…', row: 'going into deep sleep…' },
  start: { label: 'Wake', busy: 'Waking…', status: 'waking… (from deep sleep this takes up to a minute)', row: 'waking…' },
  delete: { label: 'Archive…', busy: 'Archiving…', status: 'archiving… with large volumes this can take a few minutes', row: 'archiving…' },
  lock: { label: 'Lock…', busy: 'Locking…', status: 'locking…', row: 'locking…' },
  unlock: { label: 'Unlock', busy: 'Unlocking…', status: 'unlocking…', row: 'unlocking…' },
  'remove-claude-login': { label: 'Remove…', busy: 'Removing…', status: 'removing the Claude login…', row: 'removing the Claude login…' },
  // The Outgoing tab's, an admin's: its containers are made anew
  'gateway-off': { label: 'Firewall off', busy: 'Turning its firewall off…', status: 'turning its firewall off… (its containers are made anew)', row: 'firewall off…' },
  'gateway-on': { label: 'Firewall on', busy: 'Turning its firewall on…', status: 'turning its firewall on… (its containers are made anew)', row: 'firewall on…' },
}

// Resolves true for OK, false for Cancel, Esc or a click outside the buttons. notice: something to read, only OK
function confirmDialog(text, okLabel, notice = false) {
  // One at a time, each after the answer to the one before: an answer is never another question's too
  const answer = lastAnswer.then(() => askInDialog(text, okLabel, notice))
  lastAnswer = answer.catch(() => {})
  return answer
}
let lastAnswer = Promise.resolve()
function askInDialog(text, okLabel, notice) {
  const dlg = $('[data-confirm-dialog]')
  dlg.querySelector('[data-confirm-text]').textContent = text
  const ok = dlg.querySelector('[data-confirm-ok]')
  ok.textContent = okLabel
  ok.classList.toggle('danger', !notice)
  dlg.querySelector('[value="cancel"]').hidden = notice
  dlg.returnValue = ''
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true })
    dlg.showModal()
  })
}

// Sandboxes with an action running (archiving can take minutes): another sandbox can be acted on
// meanwhile; the 5 s refresh leaves a busy sandbox's panel alone
const busy = new Map() // sandbox name → the action running on it
// Being woken from this page (Wake): name → { since: when it was pressed (ms), from: the sandbox then (its status and
// wake_s) }, for the stopwatch and how long its wakes usually take
const waking = new Map()

// The panel while an action runs: buttons off, the pressed one and the status say what is happening
function markBusy(panel, action, name) {
  // Every action, in every tab (some sit in table cells, not in an .actions row)
  for (const b of panel.querySelectorAll('button[data-act], button[data-connect]')) b.disabled = true
  const pressed = panel.querySelector(`[data-act="${action}"]`)
  if (pressed) { pressed.textContent = ACTIONS[action].busy; pressed.classList.add('busy') }
  const pill = panel.querySelector('.status')
  if (!pill) return
  pill.className = 'status starting'
  if (action === 'start' && waking.has(name)) pill.innerHTML = P9mPanel.wakingHtml(waking.get(name).from, waking.get(name).since, { panel: true })
  else pill.textContent = ACTIONS[action].status
}

async function act(action) {
  const name = selected
  if (!name || busy.has(name)) return
  if (action === 'terminal') return void window.open(`/sandboxes/${encodeURIComponent(name)}/terminal`, '_blank')
  if (action === 'logs') return void window.open(`/sandboxes/${encodeURIComponent(name)}/logs`, '_blank')
  if (action === 'ssh-key') {
    try { await api(`/sandboxes/${encodeURIComponent(name)}/ssh-key`, { method: 'POST' }); renderedJSON = null; showPanel(name) }
    catch (e) { actError(e.message) }
    return
  }
  if (action === 'keep-awake') {
    const btn = $('[data-panel] [data-act="keep-awake"]')
    if (btn) { btn.disabled = true; btn.textContent = 'Resetting…' }
    try { await api(`/sandboxes/${encodeURIComponent(name)}/keep-awake`, { method: 'POST' }); renderedJSON = null; await showPanel(name) }
    catch (e) { actError(e.message); if (btn) { btn.disabled = false; btn.textContent = 'Reset' } }
    return
  }
  if (action === 'export') return openExportDialog(name)
  if (action === 'copy-env') return copyEnv(name)
  if (action === 'enable-docker' || action === 'rotate-docker-keys') {
    const rotate = action === 'rotate-docker-keys'
    const q = rotate
      ? `New Docker keys for ${shortName(name)}? Earlier exports stop working; the sandbox restarts (~30 s).`
      : `Enable Docker access for ${shortName(name)}? The sandbox restarts (~30 s).`
    if (!await confirmDialog(q, rotate ? 'Rotate' : 'Enable')) return
    try { await api(`/sandboxes/${encodeURIComponent(name)}/docker-keys`, { method: 'POST' }); renderedJSON = null; await showPanel(name) }
    catch (e) { actError(e.message) }
    return
  }
  if (action === 'sleep') return openSleepDialog()
  if (action === 'title') return openTitleDialog(name)
  if (action === 'resources') return openResourceDialog()
  if (action === 'token') return $('[data-token-dialog]') ? openTokenDialog(name) : location.reload()
  if (action === 'compose') return $('[data-compose-dialog]') ? openComposeDialog(name) : location.reload()
  if (action === 'delete' && !await confirmDialog(`Archive ${called(name)}? It disappears from the list; its configuration and data are ${P9mPanel.keptAs(document.body.dataset.archiveDays)}.`, 'Archive')) return
  if (action === 'lock' && !await confirmDialog(`Lock ${called(name)}? Once it sleeps, nothing wakes it until you unlock it. A running sandbox runs on until then.`, 'Lock')) return
  if (action === 'remove-claude-login' && !await confirmDialog(`Remove the Claude login from ${shortName(name)}? Claude Code in it asks you to sign in again, and logins to its MCP servers go too. Settings and conversations stay. End running Claude sessions first: they can write it back.`, 'Remove')) return
  if (busy.has(name)) return // the same action started while the question was open
  const panel = $('[data-panel]')
  busy.set(name, action)
  if (action === 'start') { const s = sandboxes.find(x => x.name === name); waking.set(name, { since: Date.now(), from: { status: s?.status, wake_s: s?.wake_s } }) }
  markBusy(panel, action, name)
  renderRows()
  $('[data-act-error]').hidden = true
  let left = false
  try {
    if (action === 'delete') await api(`/sandboxes/${encodeURIComponent(name)}`, { method: 'DELETE' })
    else if (action === 'unlock') await api(`/sandboxes/${encodeURIComponent(name)}/lock`, { method: 'DELETE' })
    else if (action === 'remove-claude-login') left = (await api(`/sandboxes/${encodeURIComponent(name)}/claude-login`, { method: 'DELETE' })).claude_login?.stored === true
    else await api(`/sandboxes/${encodeURIComponent(name)}/${action}`, { method: 'POST' })
    busy.delete(name); waking.delete(name)
    // The user may have moved on to another sandbox meanwhile: its panel is not ours to change
    if (action === 'delete' && selected === name) {
      showGone(name, `${shortName(name)} is archived.`)
      document.getElementById('details-title').focus()
    }
    await loadList()
    if (selected === name) { renderedJSON = null; await showPanel(name) }
    const err = $('[data-act-error]')
    if (left && selected === name && err) { err.textContent = 'A Claude login is still there: a running Claude wrote it back, or its container is stopped.'; err.hidden = false }
  } catch (e) {
    // At the running limit: let the owner choose which running sandbox sleeps instead
    if (action === 'start' && (e.body?.reason === 'running' || e.body?.reason === 'room')) { busy.delete(name); waking.delete(name); renderRows(); if (selected === name) { renderedJSON = null; await showPanel(name) } return openSwapDialog(name, e.body.running, e.body.limit) }
    busy.delete(name); waking.delete(name)
    renderRows()
    if (selected !== name) {
      // shown in the panel the user is on now, saying which sandbox it is about
      await loadList()
      const text = `${shortName(name)}: ${e.message}`
      if (selected) actError(text)
      else alert(text) // the list has no place for it
      return
    }
    renderedJSON = null
    await showPanel(name)
    const err = $('[data-act-error]')
    if (err) { err.textContent = e.message; err.hidden = false }
  }
}

// ---------- SSH keys ----------
let sshKeys = []
async function loadSshKeys() {
  try { sshKeys = await api('/ssh-keys'); renderSshKeys() } catch (e) { $('[data-ssh-key-rows]').innerHTML = `<tr><td class="error" colspan="5">${esc(e.message)}</td></tr>` }
}
const renderSshKeys = () => keepingSortFocus(() => {
  const cols = P9mPanel.SSH_KEY_COLUMNS
  $('[data-ssh-key-head]').innerHTML = P9mPanel.headRow('ssh-keys', cols, sorts['ssh-keys'])
  moreOf($('[data-ssh-key-rows]'), 'ssh-keys', 'keys')
  // One added since the page was opened is not behind More (oldest first: it is the last)
  const fresh = P9mMore.newcomers('ssh-keys', sshKeys.map(k => k.id))
  $('[data-ssh-key-rows]').innerHTML = sshKeys.length ? P9mPanel.sortRows(sshKeys, cols, sorts['ssh-keys']).map(k => `<tr${k.problem || fresh.has(k.id) ? ' data-keep' : ''}>
      <td>${esc(k.name)}${k.problem ? ` <span class="warn">${esc(k.problem)}</span>` : ''}</td><td>${esc(k.type)}</td><td><code>${esc(k.fingerprint)}</code></td><td>${esc(new Date(k.created_at).toLocaleDateString())}</td>
      <td><button class="danger" data-delete-key="${esc(k.id)}" data-key-name="${esc(k.name)}">Delete</button></td></tr>`).join('')
      : '<tr><td class="muted" colspan="5">No keys yet: add one below to SSH into your sandboxes.</td></tr>'
})

function initSshKeys() {
  redraw = renderSshKeys
  const form = $('[data-ssh-key-form]')
  form.addEventListener('submit', async ev => {
    ev.preventDefault()
    const err = $('[data-ssh-key-error]')
    err.hidden = true
    const data = Object.fromEntries(new FormData(form))
    try {
      await api('/ssh-keys', { method: 'POST', body: JSON.stringify({ key: data.key, ...(data.name ? { name: data.name } : {}) }) })
      form.reset()
      loadSshKeys()
    } catch (e) { err.textContent = e.message; err.hidden = false }
  })
  $('[data-ssh-key-rows]').addEventListener('click', async e => {
    const b = e.target.closest('button[data-delete-key]'); if (!b) return
    if (!await confirmDialog(`Delete the key ${b.dataset.keyName}? It stops letting you into your sandboxes at once.`, 'Delete')) return
    try {
      const { not_updated: behind = [] } = await api(`/ssh-keys/${encodeURIComponent(b.dataset.deleteKey)}`, { method: 'DELETE' })
      loadSshKeys()
      if (behind.length) alert(`The key is deleted, but it could not be taken out of these sandboxes yet, and still opens them: ${behind.join(', ')}. Purgatorium tries again every minute.`)
    } catch (err) { alert(err.message) }
  })
  loadSshKeys()
}

// ---------- TCP connect dialog ----------
// The container's own port says which service it is; anything else gets only the generic TLS recipe
const CONNECT_KINDS = { 5432: 'postgres', 6379: 'redis', 22: 'ssh', 2222: 'ssh' }
function openConnectDialog(hostPort, { port, user, demoPassword, keyFile } = {}) {
  const kind = CONNECT_KINDS[port]
  $('[data-connect-host]').textContent = hostPort
  for (const el of document.querySelectorAll('[data-connect-kind]')) el.hidden = el.dataset.connectKind !== kind
  const login = $('[data-connect-login]')
  const parts = [user && `User: <code>${esc(user)}</code>`,
    demoPassword && `Password: <code data-secret hidden>${esc(demoPassword)}</code> <button class="link" data-show>show</button>`].filter(Boolean)
  login.innerHTML = parts.join(' · ')
  login.hidden = !parts.length
  const issuer = document.body.dataset.strict, certificate = issuer !== undefined
  for (const el of document.querySelectorAll('[data-connect-certificate]')) el.hidden = !certificate
  for (const [key, text] of Object.entries(P9mPanel.connectTexts(hostPort, { user, keyFile, origin: location.origin, certificate, issuer }))) $(`[data-connect-${key}]`).textContent = text
  $('[data-connect-dialog]').showModal()
}

// ---------- starter stack viewer ----------
async function openComposeDialog(name) {
  $('[data-compose-name]').textContent = shortName(name)
  $('[data-compose-text]').textContent = 'Loading…'
  $('[data-compose-dialog]').showModal()
  try {
    const { starter } = await api(`/sandboxes/${encodeURIComponent(name)}/compose`)
    $('[data-compose-text]').textContent = starter ?? 'No starter stack was deployed into this sandbox.'
  } catch (e) { $('[data-compose-text]').textContent = e.message }
}

function initComposeDialog() {
  if (!$('[data-compose-dialog]')) return
  $('[data-compose-copy]').addEventListener('click', async e => {
    await navigator.clipboard.writeText($('[data-compose-text]').textContent)
    e.target.textContent = 'Copied'; setTimeout(() => { e.target.textContent = 'Copy' }, 1500)
  })
}

// ---------- sleep settings ----------
// ---------- CPU and memory ----------
let meInfo = null // GET /me: defaults, ceiling (and the host for the admin) for the forms
const GB = 1024 ** 3
const memInput = b => b % GB === 0 ? `${b / GB}g` : `${Math.round(b / 1024 ** 2)}m`
function usageCell(s) {
  // Its disk has a column of its own (diskCell)
  if (s.status !== 'running' || !s.usage || !s.limits) return '<span class="muted">—</span>'
  return `${Math.round(s.usage.cpu / s.limits.cpus * 100)}% · ${fmtBytes(s.usage.memory)}`
}
function ceilingText() {
  const r = meInfo?.resources
  if (!r) return ''
  return r.host ? `up to the host: ${r.host.cpus} CPUs, ${fmtBytes(r.host.memory)}` : `up to ${r.ceiling.cpus} CPUs and ${fmtBytes(r.ceiling.memory)}`
}
function showResourceHint() {
  const r = meInfo?.resources
  const hint = $('[data-resource-hint]')
  if (!r || !hint) return
  const form = $('[data-new-form]')
  form.cpus.placeholder = String(r.defaults.cpus)
  form.memory.placeholder = memInput(r.defaults.memory)
  hint.textContent = `default ${r.defaults.cpus} CPUs and ${fmtBytes(r.defaults.memory)}; ${ceilingText()}`
}
function openResourceDialog() {
  const s = renderedJSON && JSON.parse(renderedJSON)
  const l = s?.limits || meInfo?.resources?.defaults
  const form = $('[data-resource-form]')
  form.cpus.value = l ? String(l.cpus) : ''
  form.memory.value = l ? memInput(l.memory) : ''
  // What it opened with: only the fields changed are sent (an untouched one is not checked against the ceiling again)
  form.dataset.cpus = form.cpus.value
  form.dataset.memory = form.memory.value
  // Only the admin sets the disk limit
  const admin = !!meInfo?.resources?.host
  $('[data-disk-field]').hidden = !admin
  form.disk.value = admin && s?.disk ? memInput(s.disk.limit) : ''
  form.dataset.disk = form.disk.value
  $('[data-disk-limit-kind]').textContent = s?.disk ? P9mPanel.diskLimitKind(s.disk) : ''
  $('[data-resource-ceiling]').textContent = ceilingText()
  $('[data-resource-error]').hidden = true
  $('[data-resource-dialog]').showModal()
}
async function submitResources(ev) {
  if (ev.submitter?.value !== 'save') return
  ev.preventDefault()
  const name = selected
  const form = ev.target
  const change = {}
  if (form.cpus.value.trim() !== form.dataset.cpus) change.cpus = form.cpus.value.trim()
  if (form.memory.value.trim() !== form.dataset.memory) change.memory = form.memory.value.trim()
  if (!$('[data-disk-field]').hidden && form.disk.value.trim() && form.disk.value.trim() !== form.dataset.disk) change.disk = form.disk.value.trim()
  if (!Object.keys(change).length) { $('[data-resource-dialog]').close(); return }
  const btn = ev.submitter
  btn.disabled = true
  try {
    const done = await api(`/sandboxes/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(change) })
    $('[data-resource-dialog]').close()
    if (done?.note) alert(done.note)
    await loadList()
    if (selected === name) { renderedJSON = null; showPanel(name) }
  } catch (e) {
    const err = $('[data-resource-error]'); err.textContent = e.message; err.hidden = false
  } finally { btn.disabled = false }
}

// ---------- a sandbox's title ----------
let titleFor = null
function openTitleDialog(name) {
  const form = $('[data-caption-form]')
  titleFor = name
  form.elements.title.value = titleOf(name) ?? ''
  $('[data-caption-name]').textContent = shortName(name)
  $('[data-caption-error]').hidden = true
  $('[data-caption-dialog]').showModal()
}
async function submitTitle(ev) {
  if (ev.submitter?.value !== 'save') return
  ev.preventDefault()
  const name = titleFor, err = $('[data-caption-error]')
  ev.submitter.disabled = true
  try {
    await api(`/sandboxes/${encodeURIComponent(name)}/title`, { method: 'PUT', body: JSON.stringify({ title: ev.target.elements.title.value }) })
    $('[data-caption-dialog]').close()
    await loadList()
    await showPanel(name)
  } catch (e) { err.textContent = e.message; err.hidden = false } finally { ev.submitter.disabled = false }
}

function openSleepDialog() {
  const s = renderedJSON && JSON.parse(renderedJSON)
  const form = $('[data-sleep-form]')
  form.idle_timeout.value = s?.idle_timeout || ''
  form.deep_sleep_after.value = s?.deep_sleep_after || ''
  $('[data-sleep-error]').hidden = true
  $('[data-sleep-dialog]').showModal()
}

async function submitSleep(ev) {
  if (ev.submitter?.value !== 'save') return
  ev.preventDefault()
  const name = selected
  const data = Object.fromEntries(new FormData(ev.target))
  const btn = ev.submitter
  btn.disabled = true
  try {
    // Only what was changed: a sandbox may keep a value from before the server's limit (SANDBOX_MAX_*), which
    // must not stop a change of the other one
    const was = JSON.parse(renderedJSON || '{}')
    const changes = {}
    if (data.idle_timeout !== (was.idle_timeout || '')) changes.idle_timeout = data.idle_timeout
    if (data.deep_sleep_after !== (was.deep_sleep_after || '')) changes.deep_sleep_after = data.deep_sleep_after
    if (Object.keys(changes).length) await api(`/sandboxes/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(changes) })
    $('[data-sleep-dialog]').close()
    await loadList()
    if (selected === name) { renderedJSON = null; showPanel(name) }
  } catch (e) {
    const err = $('[data-sleep-error]'); err.textContent = e.message; err.hidden = false
  } finally { btn.disabled = false }
}

// The runtimes and templates as the server listed them (a runtime's docker: false is a VM)
const catalogs = new Map()
// A runtime without Docker (a VM) starts with the empty template, and has no stack to deploy
function applyRuntime() {
  const form = $('[data-new-form]')
  const vm = (catalogs.get('/runtimes') || []).find(r => r.name === form.runtime.value)?.docker === false
  const tpl = form.template
  if (vm && [...tpl.options].some(o => o.value === 'empty')) { tpl.value = 'empty'; void showTemplateStack('empty') }
  tpl.disabled = vm
  form.create_inner_stack.disabled = vm
  if (vm) form.create_inner_stack.checked = false
  $('[data-vm-hint]').hidden = !vm
}

// Fills a select from GET /runtimes or /templates once, with the server's default selected. A runtime or a
// template that cannot run here (missing) says why in its option and is not preselected: the first one that can run is,
// if the default cannot
async function fillCatalog(sel, path) {
  if (sel.options.length) return
  try {
    const items = await api(path)
    const ok = t => !t.missing
    const chosen = items.find(t => t.default && ok(t)) ?? items.find(ok)
    catalogs.set(path, items)
    sel.innerHTML = items.map(t => `<option value="${esc(t.name)}"${t === chosen ? ' selected' : ''}>${esc(P9mPanel.runtimeOption(t))}</option>`).join('')
  } catch { sel.innerHTML = '<option value="">default</option>' }
}

// The selected template's starter stack, to look at: a sandbox starts with it as it is (it cannot be edited)
let shownTemplate = null

async function showTemplateStack(name) {
  const box = $('[data-compose-view]')
  shownTemplate = name
  try {
    const t = await api(`/templates/${encodeURIComponent(name)}`)
    const text = t.compose.replace(/\r\n?/g, '\n')
    box.textContent = /^services:\s*\{\}\s*$/m.test(text) || !/^services:/m.test(text) ? 'No starter stack: deploy your apps with docker, SSH or an agent.' : text
  } catch (e) {
    box.textContent = `Could not load the ${name} template: ${e.message}`
  }
}

// Opens at once: the runtimes, templates and the template's stack fill in
async function openNewDialog() {
  const dlg = $('[data-new-dialog]')
  $('[data-new-error]').hidden = true
  dlg.showModal()
  await Promise.all([fillCatalog($('[data-runtimes]'), '/runtimes'), fillCatalog($('[data-templates]'), '/templates')])
  applyRuntime()
  const tpl = $('[data-templates]').value
  if (shownTemplate !== tpl) await showTemplateStack(tpl)
}

/** The sleep times the form opens with */
const sleepBegins = form => ({ idle_timeout: form.idle_timeout.defaultValue, deep_sleep_after: form.deep_sleep_after.defaultValue })
/** Its fields; a disabled one (a VM's empty template) is not in FormData */
const newFormData = form => ({ template: form.template.value, ...Object.fromEntries(new FormData(form)) })

async function submitNew(ev) {
  if (ev.submitter?.value !== 'create') return
  ev.preventDefault()
  const form = ev.target
  const data = newFormData(form)
  const body = P9mPanel.newSandboxBody(data, form.create_inner_stack.checked, sleepBegins(form))
  // The server names it: under a word of its own until the answer says which
  let full = P9mPanel.unnamedKey(prefix, pending)
  // Reset now, not when the create finishes (that can take a minute): a dialog opened meanwhile
  // must not lose what is being typed. A failed create puts the submitted values back.
  const draft = { values: data, inner: form.create_inner_stack.checked }
  form.reset()
  pending.set(full, Date.now())
  if (listLoaded) before.set(full, new Set([...sandboxes.map(s => s.name), ...pending.keys()]))
  else before.delete(full)
  $('[data-new-dialog]').close()
  renderRows()
  void openDetails(full)
  let made
  try {
    made = await api('/sandboxes', { method: 'POST', body: JSON.stringify(body) })
  } catch (e) {
    pending.delete(full)
    before.delete(full)
    renderRows()
    // The list may have shown it under its name while it was being made: read again
    void loadList()
    // Moved on to another sandbox meanwhile: its page stays
    if (selected === full) await details.leave(true)
    const dlg = $('[data-new-dialog]')
    const err = $('[data-new-error]')
    // Opened again meanwhile for another sandbox: say what failed, leave what is being typed alone
    if (dlg.open) { err.textContent = `An earlier create failed: ${e.message}`; err.hidden = false; return }
    for (const [k, v] of Object.entries(draft.values)) { const el = form.elements[k]; if (el && el.type !== 'checkbox') el.value = v }
    form.create_inner_stack.checked = draft.inner
    applyRuntime()
    err.textContent = e.message; err.hidden = false
    dlg.showModal()
    return
  }
  const shown = selected === full
  P9mPanel.nowNamed(pending, full, made.name, before)
  full = made.name
  // Moved on to another sandbox meanwhile: its page stays
  if (shown) { await details.leave(true); void openDetails(full) }
  // Its apps answer by now (the create waits for its router): its own details first, then the whole list, which can
  // take a few seconds on a server with many sandboxes
  try {
    const s = onLocalClock(await api(`/sandboxes/${encodeURIComponent(full)}`))
    sandboxes = [...sandboxes.filter(x => x.name !== full), s]
    pending.delete(full)
    renderRows()
    if (selected === full) showPanel(full)
  } catch { /* the list below brings it */ }
  await loadList()
  // Made, whatever the two reads said: its page asks for it again, and says what is wrong
  if (pending.delete(full)) renderRows()
  if (selected === full) showPanel(full)
}

/** A click on a link that asks for a tab or window of its own: the browser's. */
const ownTab = e => e.ctrlKey || e.metaKey || e.shiftKey || e.altKey

function initSandboxes() {
  redraw = renderRows
  // Defaults and ceilings for the resource fields, in every view (loadQuota only runs in "mine")
  api('/me').then(m => { meInfo = m; showResourceHint() }).catch(() => {})
  $('[data-title]').textContent = view === 'all' ? 'All sandboxes' : 'My sandboxes'
  // The filter, in both lists: free text (name, status, template, apps; the owner too in All sandboxes) and status
  $('[data-filters]').hidden = false
  $('[data-filter-text]').placeholder = view === 'all' ? 'Filter by name, owner, app…' : 'Filter by name, status, app…'
  const filterChanged = () => { P9mMore.reset(view); renderRows() }
  $('[data-filter-text]').addEventListener('input', filterChanged)
  $('[data-filter-status]').addEventListener('change', filterChanged)
  // From the app bar search on another page: ?q=…; from the Overview: /admin?status=running, /admin?owner=…
  const q = new URLSearchParams(location.search)
  if (q.get('q')) $('[data-filter-text]').value = q.get('q')
  if (view === 'all') {
    if (q.get('owner')) $('[data-filter-text]').value = q.get('owner')
    if (q.get('status')) $('[data-filter-status]').value = q.get('status')
  }
  $('[data-details-back]').addEventListener('click', () => details.leave())
  $('[data-crumb-root]')?.addEventListener('click', e => { if (details.shown() && !ownTab(e)) { e.preventDefault(); void details.leave() } })
  // The app bar search is the list's: Enter in it goes there. Here and for Esc the key ends with that (preventDefault):
  // it would answer the question about unsaved text that it opens
  $('[data-filter-text]').addEventListener('keydown', e => { if (e.key === 'Enter' && details.shown()) { e.preventDefault(); void details.leave() } })
  // Esc goes back to the list, but not while a dialog is open or when the account menu or the rail used it (ui/shell.js)
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented || !details.shown() || document.querySelector('dialog[open]') || P9mShell.typing(e.target)) return
    e.preventDefault()
    void details.leave()
  })
  // The document itself is left (another page, a reload, the tab closed): the browser asks. The Ports drafts go with it too,
  // also those of a sandbox not shown now
  window.addEventListener('beforeunload', e => {
    if (!window.p9mSignedOut && (typedInDetails() || portsDraft.size || waitingTurn)) e.preventDefault()
  })
  // The whole row opens it; its name is a link, for the keyboard and for a tab of its own
  $('[data-rows]').addEventListener('click', e => {
    const tr = e.target.closest('tr[data-name]')
    if (!tr || e.target.closest('.pick') || (e.target.closest('a') && ownTab(e))) return
    e.preventDefault()
    void openDetails(tr.dataset.name)
  })
  $('[data-connect-login]')?.addEventListener('click', e => {
    const b = e.target.closest('button[data-show]'); if (!b) return
    const s = b.parentElement.querySelector('[data-secret]'); s.hidden = !s.hidden; b.textContent = s.hidden ? 'show' : 'hide'
  })
  $('[data-panel]').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return
    if (b.dataset.tab) return selectTab(b.dataset.tab)
    if (b.dataset.copyText !== undefined) return void copyText(b)
    if (b.dataset.deleteDigest) return void deleteVersion(b)
    if (b.dataset.containerTerminal) return void window.open(`/sandboxes/${encodeURIComponent(selected)}/terminal?container=${encodeURIComponent(b.dataset.containerTerminal)}`, '_blank')
    if (b.dataset.filesPath) return void loadFiles(selected, b.dataset.filesPath)
    if ('filesVolumes' in b.dataset) return void loadFiles(selected, 'volumes')
    if (b.dataset.filesDelete) return void deleteFile(b.dataset.filesDelete)
    if (b.dataset.mountRemove) return void changeMount(null, b.dataset.mountRemove)
    if ('portsAdd' in b.dataset) { const form = b.closest('[data-ports-form]'); form.querySelector('tbody').insertAdjacentHTML('beforeend', P9mPanel.portRow()); return void portsChanged(form) }
    if ('portsRemove' in b.dataset) {
      const form = b.closest('[data-ports-form]'); b.closest('[data-ports-row]').remove()
      if (!form.querySelector('[data-ports-row]')) form.querySelector('tbody').insertAdjacentHTML('beforeend', P9mPanel.portRow())
      return void portsChanged(form)
    }
    if (b.dataset.activityRetry !== undefined) return retryActivity()
    if (b.dataset.backupNow !== undefined) return void changeBackups('', 'POST', {}, () => `${shortName(selected)} will be backed up now.`)
    if (b.dataset.show !== undefined) {
      const s = b.parentElement.querySelector('[data-secret]'); s.hidden = !s.hidden; b.textContent = s.hidden ? 'show' : 'hide'
      const mask = b.parentElement.querySelector('[data-secret-mask]'); if (mask) mask.hidden = !s.hidden
    }
    if (b.dataset.connect) { if ($('[data-connect-dialog]')) openConnectDialog(b.dataset.connect, { port: Number(b.dataset.port), user: b.dataset.user, demoPassword: b.dataset.demoPassword, keyFile: b.dataset.keyFile }); else location.reload(); return }
    if (b.dataset.egressAct) return void egressAct(b, selected)
    if ('keysDismiss' in b.dataset) return void loadKeys(selected, {})
    if (b.dataset.act) act(b.dataset.act)
  })
  $('[data-panel]').addEventListener('change', e => { if (e.target.dataset?.keyUse) void useKey(e.target) })
  // The Files tab: a new folder, files picked or dropped
  $('[data-panel]').addEventListener('submit', e => { if (e.target.matches('[data-files-mkdir]')) { e.preventDefault(); void makeFolder(e.target) } })
  // Resources: a host folder to mount; the target's placeholder shows the default (/mnt/<last part of the host path>)
  $('[data-panel]').addEventListener('submit', e => { if (e.target.matches('[data-mount-form]')) { e.preventDefault(); void changeMount(e.target) } })
  $('[data-panel]').addEventListener('submit', e => { if (e.target.matches('[data-app-names-form]')) { e.preventDefault(); void saveAppNames(e.target) } })
  $('[data-panel]').addEventListener('submit', e => { if (e.target.matches('[data-ports-form]')) { e.preventDefault(); void savePorts(e.target) } })
  // The Ports editor: tcp shows that its address needs no sign-in, invited asks who; every change is kept as a draft
  $('[data-panel]').addEventListener('input', e => { const form = e.target.closest('[data-ports-form]'); if (form) portsChanged(form) })
  $('[data-panel]').addEventListener('change', e => {
    const form = e.target.closest('[data-ports-form]'); if (!form) return
    const row = e.target.closest('[data-ports-row]')
    if (e.target.name === 'type') row.querySelector('[data-ports-tcp-warning]').hidden = e.target.value !== 'tcp'
    if (e.target.name === 'access') row.querySelector('[name=allow]').hidden = e.target.value !== 'invited'
    portsChanged(form)
  })
  $('[data-panel]').addEventListener('submit', e => { if (e.target.matches('[data-backup-on], [data-backup-off], [data-backup-restore]')) { e.preventDefault(); void submitBackups(e.target) } })
  // The Outgoing tab's Private addresses open too (the admin's): a checkbox
  $('[data-panel]').addEventListener('change', e => { if (e.target.matches('input[data-egress-act]')) void egressAct(e.target, selected) })
  initEgressNotice()
  $('[data-panel]').addEventListener('input', e => {
    if (!e.target.matches('[data-mount-form] [name=host]')) return
    const last = e.target.value.trim().replace(/\/+$/, '').split('/').pop()
    e.target.form.querySelector('[name=target]').placeholder = `/mnt/${last || '<folder name>'}`
  })
  $('[data-panel]').addEventListener('change', e => { if (e.target.matches('[data-files-input]')) { void uploadFiles({ files: picked(e.target.files) }); e.target.value = '' } })
  $('[data-panel]').addEventListener('dragover', e => { const z = e.target.closest('[data-files]'); if (z && e.dataTransfer?.types.includes('Files')) { e.preventDefault(); z.classList.add('drop') } })
  $('[data-panel]').addEventListener('dragleave', e => { const z = e.target.closest('[data-files]'); if (z && !z.contains(e.relatedTarget)) z.classList.remove('drop') })
  $('[data-panel]').addEventListener('drop', e => { const z = e.target.closest('[data-files]'); if (!z) return; e.preventDefault(); z.classList.remove('drop'); void dropped(e.dataTransfer).then(uploadFiles, err => filesStatus(`Could not read what was dropped: ${err.message}`, true)) })
  $('[data-panel]').addEventListener('keydown', e => {
    const t = e.target.closest('[role="tab"]'); if (!t) return
    const ids = [...$('[data-panel]').querySelectorAll('[role="tab"]')].map(b => b.dataset.tab), i = ids.indexOf(t.dataset.tab)
    const next = { ArrowRight: ids[(i + 1) % ids.length], ArrowLeft: ids[(i - 1 + ids.length) % ids.length], Home: ids[0], End: ids[ids.length - 1] }[e.key]
    if (next) { e.preventDefault(); selectTab(next, true) }
  })
  initPicked()
  $('[data-new]').addEventListener('click', openNewDialog)
  $('[data-new-form]').addEventListener('submit', submitNew)
  $('[data-templates]').addEventListener('change', e => showTemplateStack(e.target.value))
  $('[data-runtimes]').addEventListener('change', applyRuntime)
  $('[data-sleep-form]').addEventListener('submit', submitSleep)
  $('[data-caption-form]').addEventListener('submit', submitTitle)
  // Enter in a title is the blue button's: the browser would press the form's first one, Cancel, and lose what was typed
  for (const form of [$('[data-caption-form]'), $('[data-new-form]')]) form.elements.title.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return
    e.preventDefault()
    form.requestSubmit(form.querySelector('button.primary'))
  })
  $('[data-resource-form]').addEventListener('submit', submitResources)
  initTokenDialog()
  initExportDialog()
  initComposeDialog()
  initSwapDialog()
  details.start()
  loadList().then(() => {
    firstList = true
    if (details.shown()) void showDetails(details.shown())
    if (view === 'mine') wakeFromLink()
  })
  setInterval(async () => {
    await loadList()
    // Archived elsewhere: say so once, as after Archive here, instead of asking for it (404) every 5 s
    if (P9mPanel.vanished(selected, sandboxes, pending) && !busy.has(selected)) {
      return showGone(selected, `${shortName(selected)} is archived.`)
    }
    if (selected && !pending.has(selected) && !busy.has(selected)) showPanel(selected)
  }, 5000)
}

// ---------- running limit: choose what sleeps ----------
function openSwapDialog(name, running, limit = running.length) {
  const dlg = $('[data-swap-dialog]')
  $('[data-swap-text]').textContent = `You can have ${limit} sandbox${limit === 1 ? '' : 'es'} running. Put one to sleep to wake ${shortName(name)}:`
  $('[data-swap-options]').innerHTML = running.map((r, i) => `<label class="check"><input type="radio" name="sleep" value="${esc(r)}"${i ? '' : ' checked'}> ${esc(shortName(r))}</label>`).join('')
  $('[data-swap-ok]').textContent = `Sleep it and wake ${shortName(name)}`
  $('[data-swap-error]').hidden = true
  dlg.dataset.sandbox = name
  dlg.showModal()
}
function initSwapDialog() {
  const form = $('[data-swap-form]')
  form.addEventListener('submit', async ev => {
    if (ev.submitter?.value !== 'swap') return
    ev.preventDefault()
    const dlg = $('[data-swap-dialog]'), name = dlg.dataset.sandbox, btn = ev.submitter
    btn.disabled = true
    try {
      await api(`/sandboxes/${encodeURIComponent(name)}/start`, { method: 'POST', body: JSON.stringify({ sleep: new FormData(form).get('sleep') }) })
      dlg.close()
      await loadList(); renderedJSON = null; await openDetails(name)
    } catch (e) { const err = $('[data-swap-error]'); err.textContent = e.message; err.hidden = false } finally { btn.disabled = false }
  })
}
// From the limit page of an asleep app: /?wake=<name>
async function wakeFromLink() {
  const name = new URLSearchParams(location.search).get('wake')
  if (!name) return
  history.replaceState(null, '', location.pathname)
  try { await api(`/sandboxes/${encodeURIComponent(name)}/start`, { method: 'POST' }); await loadList(); await openDetails(name) }
  catch (e) { if (e.body?.reason === 'running' || e.body?.reason === 'room') openSwapDialog(name, e.body.running, e.body.limit); else alert(e.message) }
}

// ---------- tokens ----------
// Sandboxes the signed-in user owns (a token can only be limited to one of those)
async function ownSandboxes() {
  try { return (await api('/sandboxes')).filter(s => (s.owner || 'admin') === me) } catch { return [] }
}

async function openTokenDialog(sandbox) {
  const select = $('[data-token-sandbox]')
  const own = await ownSandboxes()
  select.innerHTML = `<option value="">All my sandboxes</option>` +
    own.map(s => `<option value="${esc(s.name)}">${esc(shortName(s.name))}</option>`).join('')
  select.value = sandbox && own.some(s => s.name === sandbox) ? sandbox : ''
  $('[data-token-error]').hidden = true
  $('[data-token-dialog]').showModal()
}

function initTokenDialog(onCreated) {
  // A page from an older server (or an old cached page) has no token dialog: do not take the rest of the page down with it
  if (!$('[data-token-form]')) return
  $('[data-token-form]').addEventListener('submit', async ev => {
    if (ev.submitter?.value !== 'create') return
    ev.preventDefault()
    const data = Object.fromEntries(new FormData(ev.target))
    if (!data.sandbox) delete data.sandbox
    try {
      const created = await api('/tokens', { method: 'POST', body: JSON.stringify(data) })
      $('[data-token-dialog]').close()
      ev.target.reset()
      $('[data-created-token]').textContent = created.token
      $('[data-created-scope]').textContent = created.sandbox ? ` Works only for sandbox ${shortName(created.sandbox)}.` : ''
      $('[data-download-env]').dataset.sandbox = created.sandbox || ''
      $('[data-copy]').textContent = 'Copy'
      $('[data-token-created]').showModal()
      onCreated?.()
    } catch (e) { const err = $('[data-token-error]'); err.textContent = e.message; err.hidden = false }
  })
  $('[data-copy]').addEventListener('click', async e => {
    await navigator.clipboard.writeText($('[data-created-token]').textContent)
    e.target.textContent = 'Copied'
  })
  // Made here, from the token on screen (the only moment it exists in clear): the server keeps no copy
  $('[data-download-env]').addEventListener('click', e => {
    const sandbox = e.target.dataset.sandbox
    const text = agentEnv({ url: location.origin, token: $('[data-created-token]').textContent, sandbox })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }))
    a.download = 'p9m.env' // a leading-dot name is renamed by browsers (Chrome saves .env as env.txt)
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  })
}

function agentEnv({ url, token, sandbox }) {
  return [
    '# Purgatorium sandbox access for a coding agent. A secret: keep this file out of git.',
    `P9M_URL=${url}`,
    `P9M_TOKEN=${token}`,
    ...(sandbox ? [`P9M_SANDBOX=${sandbox}`] : []),
    'P9M_AGENT_GUIDE=https://csakaszamok.github.io/p9m/latest/agent-guide/index.md',
    '',
  ].join('\n')
}

let tokenList = null
async function loadTokens() {
  let list, existing
  // Without the sandbox list (e.g. Docker is down) tokens are still listed and revocable; only "(deleted)" is left out
  try { [list, existing] = await Promise.all([api('/tokens'), api('/sandboxes').catch(() => null)]) } catch (e) { $('[data-token-rows]').innerHTML = `<tr><td class="error">${esc(e.message)}</td></tr>`; return }
  tokenList = { list, names: existing && new Set(existing.map(s => s.name)) }
  renderTokens()
}
const renderTokens = () => keepingSortFocus(() => {
  if (!tokenList) return
  const { list, names } = tokenList
  const cols = P9mPanel.tokenColumns(isAdmin, shortName)
  $('[data-token-head]').innerHTML = P9mPanel.headRow('tokens', cols, sorts.tokens)
  const d = iso => iso ? new Date(iso).toLocaleDateString() : '—'
  moreOf($('[data-token-rows]'), 'tokens', 'tokens')
  const fresh = P9mMore.newcomers('tokens', list.map(t => t.id))
  $('[data-token-rows]').innerHTML = list.length ? P9mPanel.sortRows(list, cols, sorts.tokens).map(t => `
    <tr${fresh.has(t.id) ? ' data-keep' : ''}>
      <td>${esc(t.name)}</td>
      <td>${t.hint ? `<code>${esc(t.hint)}</code>` : '<span class="muted">—</span>'}</td>
      ${isAdmin ? `<td>${esc(t.owner)}</td>` : ''}
      <td>${P9mPanel.tokenAccess(t, names, shortName)}</td>
      <td>${d(t.created_at)}</td><td>${t.expires_at ? d(t.expires_at) : 'never'}</td><td>${d(t.last_used_at)}</td>
      <td><button class="danger" data-revoke="${esc(t.id)}">Revoke</button></td>
    </tr>`).join('') : `<tr><td class="muted" colspan="${cols.length}">No tokens yet.</td></tr>`
})

function initTokens() {
  redraw = renderTokens
  $('[data-new-token]').addEventListener('click', () => openTokenDialog())
  initTokenDialog(loadTokens)
  $('[data-token-rows]').addEventListener('click', async e => {
    const id = e.target.closest('button')?.dataset.revoke
    if (!id || !await confirmDialog('Revoke this token? Agents using it stop working.', 'Revoke')) return
    try {
      const { not_updated: behind = [] } = await api(`/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
      loadTokens()
      if (behind.length) alert(`The token is revoked, but its SSH key could not be taken out of the Claude desktop container of these sandboxes yet, and still opens it: ${behind.join(', ')}. Purgatorium tries again every minute.`)
    } catch (err) { alert(err.message) }
  })
  loadTokens()
}

// ---------- client certificates ----------
let certificates = null
async function loadCertificates() {
  try { certificates = await api('/certificates'); renderCertificates() } catch (e) { $('[data-certificate-rows]').innerHTML = `<tr><td class="error">${esc(e.message)}</td></tr>` }
}
let invitations = null
async function loadInvitations() {
  try { invitations = await api('/certificates/invitations') } catch { return }
  renderInvitations()
}
const renderInvitations = () => keepingSortFocus(() => {
  if (!invitations) return
  $('[data-invitations]').hidden = !invitations.length
  const cols = P9mPanel.invitationColumns(isAdmin), t = iso => new Date(iso).toLocaleString()
  $('[data-invitation-head]').innerHTML = P9mPanel.headRow('invitations', cols, sorts.invitations)
  $('[data-invitation-rows]').innerHTML = P9mPanel.sortRows(invitations, cols, sorts.invitations).map(i => `<tr>
      <td>${esc(i.name)}</td>${isAdmin ? `<td>${esc(i.owner)}</td>` : ''}<td>${esc(P9mPanel.certificateOpens(i))}</td><td>${esc(t(i.created_at))}</td><td>${esc(t(i.expires_at))}</td>
      <td><button class="danger" data-cancel-invitation="${esc(i.id)}" data-invitation-name="${esc(i.name)}">Cancel</button></td></tr>`).join('')
})
// Whether the server asks for one, for the admin: it goes on only from a browser that shows it has a certificate that works
async function loadCertificateLevels() {
  const s = await api('/certificates/required').catch(() => null)
  if (s) drawCertificateLevels(s)
}
function drawCertificateLevels(s) {
  const box = $('[data-certificate-levels]'), levels = P9mPanel.certificateLevels(s), note = P9mPanel.certificateNote(s)
  $('[data-certificate-choices]').innerHTML = levels.map(l => `<label class="check"><input type="radio" name="certificate-level" value="${l.value}"${l.on ? ' checked' : ''}${l.grey ? ' disabled' : ''}> <span>${esc(l.label)}<small class="muted">${esc(l.text)}</small></span></label>`).join('')
  box.disabled = false
  box.onchange = async e => {
    const to = levels.find(l => l.value === e.target.value)
    // Cancelled: back to where the server stands
    if (!await confirmDialog(to.ask, to.ok)) { drawCertificateLevels(s); box.querySelector('input:checked').focus(); return }
    box.disabled = true
    let now = s
    try { now = { ...s, ...await api('/certificates/required', { method: 'PUT', body: JSON.stringify(to.set) }) } } catch (err) { alert(err.message) }
    drawCertificateLevels(now)
    loadCertificateLevels()
  }
  $('[data-certificate-note]').textContent = note
  $('[data-certificate-note]').hidden = !note
  $('[data-certificate-back]').hidden = !s.required
  $('[data-certificate-back] code').textContent = P9mPanel.CERTIFICATES_OFF
  $('[data-certificate-switch]').hidden = false
}
const renderCertificates = () => keepingSortFocus(() => {
  if (!certificates) return
  const cols = P9mPanel.certificateColumns(isAdmin)
  $('[data-certificate-head]').innerHTML = P9mPanel.headRow('certificates', cols, sorts.certificates)
  const d = iso => new Date(iso).toLocaleDateString()
  moreOf($('[data-certificate-rows]'), 'certificates', 'certificates')
  const fresh = P9mMore.newcomers('certificates', certificates.map(c => c.id))
  $('[data-certificate-rows]').innerHTML = certificates.length ? P9mPanel.sortRows(certificates, cols, sorts.certificates).map(c => {
    const state = P9mPanel.certificateState(c)
    return `<tr${fresh.has(c.id) ? ' data-keep' : ''}>
      <td>${esc(c.name)}</td>${isAdmin ? `<td>${esc(c.owner)}</td>` : ''}<td>${esc(P9mPanel.certificateOpens(c))}</td><td>${esc(d(c.created_at))}</td><td>${esc(d(c.expires_at))}</td>
      <td>${state === 'valid' ? 'valid' : `<span class="muted">${state}${c.revoked_at ? ` ${esc(d(c.revoked_at))}` : ''}</span>`}</td>
      <td>${state === 'valid' ? `<button class="danger" data-revoke-certificate="${esc(c.id)}" data-certificate-name="${esc(c.name)}">Revoke</button>` : ''}</td></tr>`
  }).join('') : `<tr><td class="muted" colspan="${cols.length}">No certificates yet.</td></tr>`
})

// ---------- archived sandboxes ----------
let archives = null
async function loadArchives() {
  try { archives = (await api('/archives')).archives } catch (e) {
    if (e.message !== 'signed out' && !archives) $('[data-archive-rows]').innerHTML = `<tr><td class="error">${esc(e.message)}</td></tr>`
    return
  }
  renderArchives()
}
const archiveSize = a => a.size === null ? 'size not known' : a.size < 1024 ** 2 ? 'under 1 MB' : P9mPanel.fmtBytes(a.size)
/** The archives ticked, by id */
const archivesTicked = new Set()
const archiveBoxes = () => [...document.querySelectorAll('[data-archive-pick]')].filter(b => b.checked || !b.closest('tr').hidden)
/** The head's box, and the button for those ticked */
function drawArchivesPicked() {
  const boxes = archiveBoxes(), all = $('[data-archive-pick-all]'), bar = $('[data-archive-picked]')
  if (all) { all.checked = boxes.length > 0 && boxes.every(b => b.checked); all.indeterminate = !all.checked && archivesTicked.size > 0; all.disabled = !boxes.length }
  if (!bar) return
  bar.hidden = !archivesTicked.size
  $('[data-archive-picked-count]').textContent = `${archivesTicked.size} selected`
}
// drawArchivesPicked after it: which rows are behind More is known only then
const renderArchives = () => { keepingSortFocus(drawArchives); drawArchivesPicked() }
function drawArchives() {
  if (!archives) return
  for (const id of archivesTicked) if (!archives.some(a => a.id === id)) archivesTicked.delete(id)
  const goes = archives.some(a => a.deletes_at), cols = P9mPanel.archiveColumns(isAdmin, goes)
  $('[data-archive-total]').textContent = P9mPanel.archiveTotal(archives)
  $('[data-archive-head]').innerHTML = archives.length ? P9mPanel.headRow('archives', cols, sorts.archives).replace('<tr>', '<tr><th class="pick"><label><input type="checkbox" data-archive-pick-all aria-label="Select all archives shown"></label></th>') : ''
  moreOf($('[data-archive-rows]'), 'archives', 'archived sandboxes')
  $('[data-archive-rows]').innerHTML = archives.length ? P9mPanel.sortRows(archives, cols, sorts.archives).map(a => `<tr${archivesTicked.has(a.id) ? ' data-keep' : ''}>
      <td class="pick"><label><input type="checkbox" data-archive-pick="${esc(a.id)}" aria-label="Select ${esc(P9mPanel.nameText(a.name, a.title, shortName))}"${archivesTicked.has(a.id) ? ' checked' : ''}></label></td>
      <td>${P9mPanel.nameHtml(a.name, a.title, shortName)}${a.leftover ? ' <span class="muted" title="It was only half there when it was deleted: its data, without its settings">(data only)</span>' : ''}${a.parts ? ' <span class="muted" title="It was not removed at the first try: another archive of this name may have the rest of its data">(in parts)</span>' : ''}</td>${isAdmin ? `<td>${esc(a.owner)}</td>` : ''}
      <td>${esc(new Date(a.archived_at).toLocaleString())}</td><td>${esc(archiveSize(a))}</td><td>${esc(P9mPanel.archiveKept(a)) || '<span class="muted">—</span>'}</td>${goes ? `<td>${a.deletes_at ? `${esc(new Date(a.deletes_at).toLocaleDateString())} <span class="muted goes">(${esc(P9mPanel.goesIn(a.deletes_at))})</span>` : ''}</td>` : ''}
      <td><button class="danger" data-archive-delete="${esc(a.id)}">Delete…</button></td></tr>`).join('') : `<tr><td class="muted">No archived sandboxes.</td></tr>`
}

function initArchived() {
  redraw = renderArchives
  const dlg = $('[data-archive-dialog]'), form = $('[data-archive-form]'), err = $('[data-archive-error]'), rows = $('[data-archive-rows]'), result = $('[data-archive-result]')
  // The archives the dialog is about: one, or those ticked
  let chosen = []
  const says = text => { result.textContent = text; result.hidden = !text }
  const ask = list => {
    if (!list.length) return
    chosen = list
    const one = list.length === 1, a = list[0], all = P9mPanel.archivesPicked(list)
    form.reset()
    err.hidden = true
    says('')
    $('[data-archive-name]').textContent = one ? P9mPanel.nameText(a.name, a.title, shortName) : `${all.count} archived sandboxes`
    $('[data-archive-ask]').textContent = one ? 'Type its name,' : 'Type how many they are,'
    $('[data-archive-type]').textContent = one ? shortName(a.name) : all.count
    $('[data-archive-one]').hidden = !one
    $('[data-archive-several]').hidden = one
    $('[data-archive-size]').textContent = archiveSize(a)
    $('[data-archive-at]').textContent = new Date(a.archived_at).toLocaleString()
    $('[data-archive-names]').innerHTML = one ? '' : list.map(x => `<li>${esc(P9mPanel.nameText(x.name, x.title, shortName))}${x.parts ? ' (in parts)' : ''} <span class="muted">${isAdmin ? `${esc(x.owner)}, ` : ''}${esc(new Date(x.archived_at).toLocaleDateString())}, ${esc(archiveSize(x))}</span></li>`).join('')
    $('[data-archive-sizes]').textContent = `${all.size}${all.unknown ? ' and those of unknown size' : ''}`
    $('[data-archive-parts]').hidden = !(one && all.parts)
    $('[data-archive-parts-several]').hidden = one || !all.parts
    $('[data-archive-images]').hidden = !all.images
    $('[data-archive-images-text]').textContent = `Also the images pushed to the registry under ${one ? 'this name' : 'these names'}`
    $('[data-archive-backups]').hidden = !all.backups
    $('[data-archive-backups-text]').textContent = `Also ${one ? 'its' : 'their'} ${P9mPanel.backupCount(all.backups)}`
    dlg.showModal()
    form.elements.name.focus()
  }
  const drop = (a, name, images, backups) => api(`/archives/${encodeURIComponent(a.id)}`, { method: 'DELETE', body: JSON.stringify({ name, images, backups }) })
  /** One after another: deleting much at once would slow down everybody's disk. What cannot go stays, ticked, with the server's reason */
  const dropSeveral = async (list, images, backups) => {
    const failed = [], cleared = new Set()
    let done = 0
    waitingTurn += list.length
    for (const [i, a] of list.entries()) {
      waitingTurn--
      if (window.p9mSignedOut) continue
      says(`Deleting ${i + 1} of ${list.length}: ${shortName(a.name)}…`)
      // Two archives of one name share their images: they go with the first
      const own = `${a.owner}/${a.name}`, withImages = images && a.images && !cleared.has(own)
      try {
        await drop(a, a.name, withImages, backups && a.backups > 0)
        done++
        if (withImages) cleared.add(own)
        archives = archives.filter(x => x.id !== a.id)
        renderArchives()
      } catch (e) { failed.push({ name: shortName(a.name), message: e.message }) }
    }
    says(P9mPanel.groupResult('deleted for good', done, failed))
  }
  let dropping = false
  // Left half way, the rest stays: the browser asks
  window.addEventListener('beforeunload', e => { if (waitingTurn && !window.p9mSignedOut) e.preventDefault() })
  rows.addEventListener('click', e => {
    const b = e.target.closest('[data-archive-delete]')
    if (b && !dropping) ask(archives.filter(a => a.id === b.dataset.archiveDelete))
  })
  $('[data-archive-delete-picked]').addEventListener('click', () => { if (!dropping) ask(P9mPanel.sortRows(archives, P9mPanel.archiveColumns(isAdmin, false), sorts.archives).filter(a => archivesTicked.has(a.id))) })
  $('[data-archive-picked-none]').addEventListener('click', () => { archivesTicked.clear(); renderArchives(); $('[data-archive-pick-all]')?.focus() })
  rows.closest('table').addEventListener('change', e => {
    const box = e.target
    if (box.dataset.archivePick) archivesTicked[box.checked ? 'add' : 'delete'](box.dataset.archivePick)
    else if ('archivePickAll' in box.dataset) {
      if (box.checked) for (const b of archiveBoxes()) archivesTicked.add(b.dataset.archivePick)
      else archivesTicked.clear()
    } else return
    // In place: a row drawn again would lose the keyboard's place
    for (const b of document.querySelectorAll('[data-archive-pick]')) { b.checked = archivesTicked.has(b.dataset.archivePick); b.closest('tr').toggleAttribute('data-keep', b.checked) }
    drawArchivesPicked()
  })
  form.addEventListener('submit', async ev => {
    if (ev.submitter?.value === 'cancel') return
    ev.preventDefault()
    const list = chosen, button = form.querySelector('[value="delete"]')
    // Two clicks would ask twice
    if (button.disabled) return
    const { name, images, backups } = form.elements
    if (list.length > 1) {
      if (name.value.trim() !== String(list.length)) { err.textContent = `Type ${list.length} to delete them for good`; err.hidden = false; return }
      const withImages = images.checked, withBackups = backups.checked
      dropping = button.disabled = $('[data-archive-delete-picked]').disabled = true
      dlg.close()
      try { await dropSeveral(list, withImages, withBackups) } finally { dropping = button.disabled = $('[data-archive-delete-picked]').disabled = false }
      loadArchives()
      return
    }
    const [a] = list
    button.disabled = true
    err.hidden = true
    try {
      await drop(a, name.value, images.checked, backups.checked)
      if (chosen === list) dlg.close()
    } catch (e) {
      if (chosen === list && dlg.open) { err.textContent = e.message; err.hidden = false } else if (e.message !== 'signed out') alert(`${shortName(a.name)}: ${e.message}`)
    } finally { button.disabled = false }
    // Also when it failed: some of it may be gone
    loadArchives()
  })
  loadArchives()
}

function initCertificates() {
  redraw = () => { renderCertificates(); renderInvitations() }
  const dlg = $('[data-certificate-dialog]'), form = $('[data-certificate-form]'), made = $('[data-certificate-created]'), invited = $('[data-invitation-created]'), err = $('[data-certificate-error]')
  const list = form.elements.sandbox, kind = form.elements.kind
  // One for a sandbox is its owner's
  const forWhom = () => {
    $('[data-certificate-owner]').hidden = !isAdmin || !!kind.value
    $('[data-certificate-sandbox]').hidden = !kind.value
    // Without a choice nothing is made: never one for everything in its place
    list.required = !!kind.value
    $('[data-certificate-guest]').hidden = kind.value !== 'guest'
    $('[data-certificate-program]').hidden = kind.value !== 'program'
    $('[data-certificate-how]').hidden = kind.value === 'program'
    form.elements.name.placeholder = kind.value === 'program' ? 'my agent' : 'phone'
  }
  kind.addEventListener('change', forWhom)
  let opened = 0
  $('[data-new-certificate]').addEventListener('click', async () => {
    form.reset()
    list.innerHTML = '<option value="">Loading…</option>'
    forWhom()
    form.owner.placeholder = me
    err.hidden = true
    dlg.showModal()
    // Only the answer to the last opening: a late one must not take away what is chosen
    const turn = ++opened
    let all
    try { all = await api('/sandboxes') } catch (e) {
      if (turn === opened) { err.textContent = `The sandboxes could not be listed: ${e.message}`; err.hidden = false }
      return
    }
    if (turn !== opened) return
    list.innerHTML = '<option value="">Choose one</option>' + all.map(s => `<option value="${esc(s.name)}">${esc(s.name)}${isAdmin && (s.owner || 'admin') !== me ? ` (${esc(s.owner)})` : ''}</option>`).join('')
  })
  // On this page only until the dialog is closed: the server keeps neither
  let file = null
  form.addEventListener('submit', async ev => {
    const how = ev.submitter?.value
    if (how !== 'create' && how !== 'invite') return
    ev.preventDefault()
    const sandbox = kind.value ? list.value : '', owner = isAdmin && !kind.value ? form.owner.value.trim() : ''
    const body = JSON.stringify({ name: form.elements.name.value, ...(owner ? { owner } : {}), ...(kind.value ? { sandbox } : {}), ...(kind.value === 'program' ? { program: true } : {}) })
    // Two clicks would make two
    ev.submitter.disabled = true
    try {
      if (how === 'invite') {
        const i = await api('/certificates/invitations', { method: 'POST', body })
        dlg.close()
        $('[data-invitation-for]').textContent = `${i.name} (${i.sandbox || i.owner})`
        $('[data-invitation-until]').textContent = new Date(i.expires_at).toLocaleString()
        $('[data-invitation-link]').textContent = i.url
        $('[data-invitation-copy]').textContent = 'Copy'
        invited.showModal()
        loadInvitations()
        return
      }
      const c = await api('/certificates', { method: 'POST', body })
      dlg.close()
      file = { name: P9mPanel.certificateFile(c.name), bytes: Uint8Array.from(atob(c.file), ch => ch.charCodeAt(0)), pem: c.pem }
      $('[data-certificate-for]').textContent = `${c.name} (${c.sandbox || c.owner})`
      $('[data-certificate-password]').textContent = c.password
      $('[data-certificate-copy]').textContent = 'Copy'
      $('[data-certificate-p12]').hidden = c.program
      $('[data-certificate-pem-part]').open = c.program
      $('[data-certificate-too-much]').hidden = !!c.sandbox
      made.showModal()
      loadCertificates()
    } catch (e) { err.textContent = e.message; err.hidden = false } finally { ev.submitter.disabled = false }
  })
  made.addEventListener('close', () => { file = null; $('[data-certificate-password]').textContent = '' })
  $('[data-certificate-copy]').addEventListener('click', async e => {
    await navigator.clipboard.writeText($('[data-certificate-password]').textContent)
    e.target.textContent = 'Copied'
  })
  invited.addEventListener('close', () => { $('[data-invitation-link]').textContent = '' })
  $('[data-invitation-copy]').addEventListener('click', async e => {
    await navigator.clipboard.writeText($('[data-invitation-link]').textContent)
    e.target.textContent = 'Copied'
  })
  $('[data-invitation-rows]').addEventListener('click', async e => {
    const b = e.target.closest('button[data-cancel-invitation]')
    if (!b || !await confirmDialog(`Cancel the invitation for "${b.dataset.invitationName}"? Its link then gives nothing.`, 'Cancel the invitation')) return
    try { await api(`/certificates/invitations/${encodeURIComponent(b.dataset.cancelInvitation)}`, { method: 'DELETE' }) } catch (err) { alert(err.message) }
    // It may have been used meanwhile: then there is a certificate
    loadInvitations()
    loadCertificates()
  })
  const save = (name, content, type) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([content], { type }))
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  $('[data-certificate-download]').addEventListener('click', () => { if (file) save(file.name, file.bytes, 'application/x-pkcs12') })
  $('[data-certificate-pem]').addEventListener('click', () => { if (file) save(file.name.replace(/\.p12$/, '.pem'), file.pem, 'application/x-pem-file') })
  $('[data-certificate-rows]').addEventListener('click', async e => {
    const b = e.target.closest('button[data-revoke-certificate]')
    if (!b || !await confirmDialog(`Revoke the certificate of "${b.dataset.certificateName}"? This cannot be undone: the device then needs a new one.`, 'Revoke')) return
    try { await api(`/certificates/${encodeURIComponent(b.dataset.revokeCertificate)}`, { method: 'DELETE' }); loadCertificates() } catch (e) { alert(e.message) }
  })
  loadCertificates()
  loadInvitations()
  if (!isAdmin) return
  loadCertificateLevels()
}

// ---------- the Keys tab (ui/keys.js builds the HTML) ----------
const keysPath = name => `/sandboxes/${encodeURIComponent(name)}/keys`
// The last action's message, kept over the redraws until the next action or Dismiss, as on the Outgoing tab
let keysSaid = { name: null }
let keysLoads = 0
/** said: an action's outcome ({} for none), which replaces the message; left out by a redraw, which keeps it. view: its answer */
async function loadKeys(name, said, view = null) {
  // An action's answer that came after another sandbox was opened
  if (selected !== name) return
  const box = $('[data-panel] [data-keys]')
  if (!box) return
  if (said !== undefined || keysSaid.name !== name) keysSaid = { name, ...said }
  const load = ++keysLoads
  try {
    const v = view ?? await api(keysPath(name))
    // A later one is newer: a list read before a save does not come back after it
    if (selected !== name || !box.isConnected || load !== keysLoads) return
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.keyUse : null
    box.innerHTML = P9mKeys.keysTab(v, { name, error: keysSaid.error, note: keysSaid.note })
    if (focused) [...box.querySelectorAll('[data-key-use]')].find(el => el.dataset.keyUse === focused)?.focus({ preventScroll: true })
  } catch (e) { if (selected === name && box.isConnected && load === keysLoads) box.innerHTML = `<p class="error">${esc(e.message)}</p>` }
}
async function useKey(tick) {
  const name = selected, use = tick.checked
  tick.disabled = true
  try { await loadKeys(name, { note: use ? 'Saved: the sandbox may use it now.' : 'Saved: the sandbox does not use it any more.' }, await api(`${keysPath(name)}/${encodeURIComponent(tick.dataset.keyUse)}`, { method: 'PUT', body: JSON.stringify({ use }) })) } catch (e) { await loadKeys(name, { error: e.message }) }
}

// ---------- Settings → Keys: the user's list ----------
let keyList = []
function renderKeys() { $('[data-key-rows]').innerHTML = P9mKeys.rows(keyList, { when: iso => new Date(iso).toLocaleString(), short: shortName }) }
function takeKeys(v) {
  keyList = v.keys
  const warn = $('[data-keys-warn]')
  warn.hidden = v.available === 'yes'
  warn.textContent = P9mKeys.UNAVAILABLE[v.available] ?? ''
  $('[data-new-key]').disabled = v.available !== 'yes'
  if (v.available === 'yes') renderKeys()
  else $('[data-key-rows]').innerHTML = '<tr><td class="muted" colspan="5">Not to be seen now.</td></tr>'
}
function keysFailed(e) { const p = $('[data-keys-error]'); p.textContent = e ? e.message : ''; p.hidden = !e }
/** What the dialog's form has now, by its fields' names */
function keyFields(form) {
  const f = new FormData(form)
  return { ...Object.fromEntries(f), sandboxes: f.getAll('sandbox') }
}
async function openKeyDialog(key, ticked = []) {
  const dialog = $('[data-key-dialog]'), form = $('[data-key-form]')
  keysFailed(null)
  const own = (await ownSandboxes()).map(s => s.name)
  const draw = (draft, error = null) => { form.innerHTML = P9mKeys.form({ key, draft, sandboxes: own, error, short: shortName }) }
  draw(key ? {} : { sandboxes: ticked })
  // Another kind has other fields; the name and the ticks stay. A secret typed for the one is not carried to the other
  form.onchange = e => {
    if (!('keyKind' in e.target.dataset) && !('keyAs' in e.target.dataset)) return
    const { token: _t, value: _v, certificate: _c, ...rest } = keyFields(form), id = e.target.id, kind = e.target.value
    draw('keyKind' in e.target.dataset ? { name: rest.name, sandboxes: rest.sandboxes, kind } : rest)
    ;(id ? document.getElementById(id) : form.querySelector(`[data-key-kind][value="${kind}"]`))?.focus()
  }
  form.onclick = e => { if (e.target.closest('[data-key-cancel]')) dialog.close() }
  form.onsubmit = async e => {
    e.preventDefault()
    const typed = keyFields(form), button = form.querySelector('button.primary')
    button.disabled = true
    try {
      const body = JSON.stringify(P9mKeys.bodyOf(typed, key))
      takeKeys(await api(key ? `/keys/${encodeURIComponent(key.id)}` : '/keys', { method: key ? 'PUT' : 'POST', body }))
      dialog.close()
    } catch (err) { draw(typed, err.message); form.querySelector('.error')?.scrollIntoView({ block: 'nearest' }) }
  }
  // What was typed does not stay in the page
  dialog.onclose = () => { form.innerHTML = '' }
  dialog.showModal()
  form.elements.name?.focus()
}
async function deleteKey(key) {
  const used = key.sandboxes.length ? ` ${key.sandboxes.map(shortName).join(', ')} can not use it any more, at once.` : ''
  if (!await confirmDialog(`Delete the key ${key.name}?${used} Where it is from it still counts: end it there too.`, 'Delete')) return
  keysFailed(null)
  try { takeKeys(await api(`/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' })) } catch (e) { keysFailed(e) }
}
async function initKeys() {
  $('[data-new-key]').addEventListener('click', () => void openKeyDialog(null))
  $('[data-key-rows]').addEventListener('click', e => {
    const b = e.target.closest('button'), key = b && keyList.find(k => k.id === (b.dataset.keyChange ?? b.dataset.keyDelete))
    if (key) void (b.dataset.keyChange ? openKeyDialog(key) : deleteKey(key))
  })
  // From a sandbox's tab: a new key for it
  const asked = new URLSearchParams(location.search).get('new')
  if (asked !== null) history.replaceState(null, '', location.pathname)
  try {
    const v = await api('/keys')
    takeKeys(v)
    if (asked !== null && v.available === 'yes') await openKeyDialog(null, [asked])
  } catch (e) { $('[data-key-rows]').innerHTML = ''; keysFailed(e) }
}

// ---------- outgoing traffic: the Outgoing tab, the notice, the admin's page (ui/egress.js builds the HTML) ----------
const egressPath = name => `/sandboxes/${encodeURIComponent(name)}/egress`
// The view last drawn in the tab: its shape (what a poll does not change in place), and the view for Make these the
// allow list. The last action's message stays over the polls until the next action or Dismiss.
let egressShown = { name: null, shape: null, view: null }
let egressSaid = {}
const egressDialogOpen = () => !!($('[data-egress-dialog]')?.open || $('[data-confirm-dialog]')?.open)
/** Draws the tab anew, keeping the focused control (by its key), the open base list and where the page was scrolled */
function drawEgress(box, html) {
  const focused = box.contains(document.activeElement) && document.activeElement.dataset.egressAct ? P9mEgress.controlKey(document.activeElement.dataset) : null
  const open = new Set([...box.querySelectorAll('details[open][data-egress-keep]')].map(d => d.dataset.egressKeep))
  const top = window.scrollY
  box.innerHTML = html
  for (const d of box.querySelectorAll('details[data-egress-keep]')) if (open.has(d.dataset.egressKeep)) d.open = true
  if (focused) [...box.querySelectorAll('[data-egress-act]')].find(el => P9mEgress.controlKey(el.dataset) === focused)?.focus({ preventScroll: true })
  if (window.scrollY !== top) window.scrollTo(window.scrollX, top)
}
/** Only the numbers of a drawing of the same shape: counts, times, sizes, each in its keyed cell */
function updateEgressNumbers(box, html) {
  const t = document.createElement('template')
  t.innerHTML = html
  const next = new Map([...t.content.querySelectorAll('[data-egress-live]')].map(el => [el.dataset.egressLive, el.textContent]))
  for (const el of box.querySelectorAll('[data-egress-live]')) {
    const v = next.get(el.dataset.egressLive)
    if (v !== undefined && el.textContent !== v) el.textContent = v
  }
}
/** said: an action's outcome ({} for none), which replaces the message; left out by a poll, which keeps it */
async function loadEgress(name, said) {
  const box = $('[data-panel] [data-egress]')
  if (!box) return
  try {
    const v = await api(egressPath(name))
    if (selected !== name || !box.isConnected) return
    if (egressShown.name !== name) egressSaid = {}
    if (said !== undefined) egressSaid = said
    egressSeen.see(name, v.waiting)
    const shape = P9mEgress.shapeOf(v)
    // One added meanwhile is not behind More
    const fresh = P9mMore.newcomers('panel allowed', P9mEgress.entryKeys(v))
    const html = P9mEgress.egressTab(v, { now: Date.now(), busy: busy.get(name), fresh, ...egressSaid })
    const drawn = egressShown.name === name && box.dataset.drawn
    egressShown = { ...egressShown, name, view: v }
    if (drawn && said === undefined) {
      if (shape === egressShown.shape) return void updateEgressNumbers(box, html)
      // A new line or entry waits while a dialog is open: the next poll draws it
      if (egressDialogOpen()) return
    }
    P9mMore.draw(document, () => drawEgress(box, html))
    egressShown.shape = shape
    box.dataset.drawn = '1'
  } catch (e) { if (selected === name && box.isConnected) box.innerHTML = `<p class="error">${esc(e.message)}</p>` }
}

/** The Allow dialog and the list's: its fields to submit(fields), which answers what is wrong or nothing (closes). */
function egressDialog(body, okLabel, submit) {
  const dlg = $('[data-egress-dialog]')
  if (!dlg) return void location.reload()
  const form = dlg.querySelector('form'), err = dlg.querySelector('[data-egress-dialog-error]')
  dlg.querySelector('[data-egress-dialog-body]').innerHTML = body
  dlg.querySelector('[data-egress-dialog-ok]').textContent = okLabel
  err.hidden = true
  form.onsubmit = async ev => {
    if (ev.submitter?.value !== 'ok') return
    ev.preventDefault()
    const btn = ev.submitter
    btn.disabled = true
    try {
      const problem = await submit(Object.fromEntries(new FormData(form)))
      if (problem) { err.textContent = problem; err.hidden = false } else dlg.close()
    } catch (e) { err.textContent = e.message; err.hidden = false } finally { btn.disabled = false }
  }
  dlg.showModal()
  dlg.querySelector('input:not([type=hidden])')?.focus()
}

/**
 * A button (or the checkbox) of the Outgoing tab or of the admin's page. name: the sandbox; on the admin's page each
 * line's own (data-sandbox). The answer is drawn again with what the server said: an error (a damaged settings file:
 * 503 and its words), a warning.
 */
async function egressAct(b, name) {
  name = b.dataset.sandbox || name
  if (!name) return
  const onPage = view === 'egress'
  const redraw = said => onPage ? loadEgressSettings(said) : loadEgress(name, said)
  const t = b.dataset.host === undefined ? null : { host: b.dataset.host, ...(b.dataset.port ? { port: Number(b.dataset.port) } : {}), ...(b.dataset.ping === 'true' ? { ping: true } : {}) }
  const call = async (method, path, body) => {
    try {
      const r = await api(`${egressPath(name)}${path}`, { method, body: JSON.stringify(body) })
      await redraw(r.warning ? { warning: r.warning } : {})
    } catch (e) { await redraw({ error: e.message }) }
  }
  const allowing = (body, hour, privateName = false, admin = false) => egressDialog(P9mEgress.allowDialog(body, { hour, privateName, admin }), 'Allow', async f => {
    const out = P9mEgress.allowBody(f)
    if (out.error) return out.error
    await api(`${egressPath(name)}/entries`, { method: 'POST', body: JSON.stringify(out) })
    await redraw({ note: `Allowed: ${out.entries.map(P9mEgress.target).join(', ')}` })
  })
  switch (b.dataset.egressAct) {
    case 'allow': case 'hour': {
      const hour = b.dataset.egressAct === 'hour'
      // A line with a port opens exactly that; a name asks for the port (443 unless another is chosen). A name refused as private,
      // allowed by an admin: through the dialog, which says that the entry opens what the name resolves to
      const privateName = b.dataset.confirm === 'name'
      if (t.port !== undefined && !privateName) return call('POST', '/entries', { entries: [t], ...(hour ? { for: '1h' } : {}) })
      return allowing(t, hour, privateName)
    }
    // An admin may make it a ping entry (the view's may.admin)
    case 'add': return allowing(null, false, false, egressShown.name === name && egressShown.view?.may?.admin === true)
    case 'ping': {
      // An admin's Allow ping on a dropped ping line: its names, else its address; asked first, for good or 1 hour
      const hosts = P9mEgress.pingHosts(b.dataset.names)
      if (!hosts.length) return
      return egressDialog(P9mEgress.pingDialog(hosts), 'Allow ping', async f => {
        const body = P9mEgress.pingBody(f, hosts)
        await api(`${egressPath(name)}/entries`, { method: 'POST', body: JSON.stringify(body) })
        await redraw({ note: `Allowed: ${body.entries.map(P9mEgress.target).join(', ')}` })
      })
    }
    case 'refuse': return call('POST', '/refuse', t)
    case 'unrefuse': return call('DELETE', '/refuse', t)
    case 'remove': return call('DELETE', '/entries', t)
    case 'ask': return redraw({ note: P9mEgress.ASK_TEXT })
    case 'base': return call('PATCH', '', { base_list: b.dataset.on === 'true' })
    case 'private': return call('PATCH', '', { private_open: b.checked })
    case 'mode': {
      const mode = b.dataset.mode
      if (b.getAttribute('aria-pressed') === 'true') return
      if (!await confirmDialog(`Switch ${shortName(name)} to ${mode} mode? Its gateway restarts: open connections are cut.`, `Switch to ${mode}`)) return
      return call('PATCH', '', { mode })
    }
    case 'gateway': {
      // An admin's: No gateway, or back behind one. Its containers are made anew, which takes as long as a restart: the
      // request waits for it (as Wake does), the panel and the list say it is under way meanwhile
      const on = b.dataset.on === 'true'
      const q = P9mEgress.gatewayConfirm(shortName(name), on)
      if (!await confirmDialog(q.text, q.ok)) return
      if (busy.has(name)) return // another action began while the question was open
      const action = on ? 'gateway-on' : 'gateway-off'
      busy.set(name, action)
      markBusy($('[data-panel]'), action)
      renderRows()
      await redraw({}) // drawn whole: its button says it is under way
      let said
      try {
        await api(egressPath(name), { method: 'PATCH', body: JSON.stringify({ gateway: on }) })
        said = { note: q.done }
      } catch (e) { said = { error: e.message } }
      busy.delete(name)
      renderRows()
      if (selected === name) { renderedJSON = null; await showPanel(name) }
      return void await redraw(said)
    }
    case 'dismiss': return redraw({})
    case 'to-firewall': {
      // From the dropped list to the Firewall section's button, which asks before it does anything
      const off = b.closest('[data-egress]')?.querySelector('[data-egress-act="gateway"]')
      off?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return void off?.focus({ preventScroll: true })
    }
    case 'make-list': {
      const v = egressShown.name === name ? egressShown.view : null
      if (!v) return
      const plan = P9mEgress.listPlan(v)
      return egressDialog(P9mEgress.listDialog(plan), 'Allow these and switch to block', async () => {
        const save = batch => api(`${egressPath(name)}/entries`, { method: 'POST', body: JSON.stringify({ entries: batch }) })
        const r = await P9mEgress.saveList(plan.allow, save)
        // The mode changes only once every entry listed is saved
        if (!P9mEgress.listSaved(r)) return void await redraw({ error: P9mEgress.listNote(r) })
        const done = await api(egressPath(name), { method: 'PATCH', body: JSON.stringify({ mode: 'block' }) })
        await redraw({ note: `Allowed ${r.saved.length} and switched to block mode.`, ...(done.warning ? { warning: done.warning } : {}) })
      })
    }
  }
}

// The notice: when a sandbox of mine has more addresses waiting (the list's poll), once per destination, at most one a minute
const egressSeen = P9mEgress.noticeKeeper(60_000)
let egressCounts = null
async function egressNotices(list) {
  const box = $('[data-egress-notice]')
  if (!box) return
  // A few at a time, each a request; the rest at the next poll
  const plan = P9mEgress.noticePlan(egressCounts, list, me)
  egressCounts = plan.counts
  for (const name of plan.fetch) {
    try { egressSeen.offer(name, shortName(name), (await api(egressPath(name))).waiting) } catch { /* the next growth */ }
  }
  const items = egressSeen.take(Date.now())
  if (!items) return
  box.innerHTML = P9mEgress.noticeHtml(items)
  box.hidden = false
}
function initEgressNotice() {
  const box = $('[data-egress-notice]')
  if (!box) return
  box.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return
    box.hidden = true
    if (b.dataset.egressOpen && sandboxes.some(s => s.name === b.dataset.egressOpen)) {
      if (await openDetails(b.dataset.egressOpen)) selectTab('egress', true)
    }
  })
}

// The admin's mark in the menu: how many lines wait for an admin, in words
async function loadAdminWaiting(w) {
  const mark = $('[data-egress-admin-mark]')
  if (!mark) return
  try {
    w ??= await api('/egress/waiting')
    const n = w.waiting.length
    mark.hidden = n === 0
    // The number alone is seen: the words with it do not fit beside the item's name
    const count = `${n}${w.more ? '+' : ''}`
    mark.innerHTML = `${esc(count)}<span class="sr-only"> waiting</span>`
    mark.title = `${count} waiting for an admin`
    // Shown in Simple too while something waits (style.css)
    mark.closest('.rail-item')?.classList.toggle('has-mark', n > 0)
  } catch { /* the next poll */ }
}

// The admin's Settings → Outgoing traffic: what waits for an admin (polled; drawn alone so typing in the form is kept), the limits
let egressWaitingJSON = null
// The last action's message on the admin's page: kept over the polls until the next action
let adminSaid = {}
async function loadEgressSettings(said) {
  const box = $('[data-egress-settings]')
  if (said !== undefined) adminSaid = said
  try {
    const [s, w] = await Promise.all([api('/egress/settings'), api('/egress/waiting')])
    // The menu's mark from the same answer: this page's poll is the only one here
    void loadAdminWaiting(w)
    const ctx = { shortName, now: Date.now() }
    const note = adminSaid.error ? `<p class="error" role="alert">⚠ ${esc(adminSaid.error)}</p>` : adminSaid.warning ? `<p class="warn" role="status">⚠ ${esc(adminSaid.warning)}</p>` : adminSaid.note ? `<p class="muted" role="status">${esc(adminSaid.note)}</p>` : ''
    const part = box.querySelector('[data-egress-waiting]')
    // The firewall's word follows every poll (pending turns active, or off); redrawn only when it changed (role="alert")
    const fw = box.querySelector('[data-egress-firewall]'), fwKey = JSON.stringify(s.firewall ?? null)
    if (part && fw && fw.dataset.key !== fwKey) { fw.innerHTML = P9mEgress.firewallNote(s.firewall); fw.dataset.key = fwKey }
    const json = JSON.stringify([w, adminSaid])
    if (part && json === egressWaitingJSON) return
    P9mMore.draw(document, () => {
      if (!part) { box.innerHTML = P9mEgress.settingsForm(s, w, ctx); box.querySelector('[data-egress-firewall]').dataset.key = fwKey }
      else part.innerHTML = P9mEgress.adminWaiting(w, ctx)
    })
    egressWaitingJSON = json
    if (note) box.querySelector('[data-egress-waiting]').insertAdjacentHTML('afterbegin', note)
  } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>` }
}
function initEgressSettings() {
  const box = $('[data-egress-settings]')
  box.addEventListener('click', e => { const b = e.target.closest('button[data-egress-act]'); if (b) void egressAct(b, null) })
  box.addEventListener('submit', async e => {
    if (!e.target.matches('[data-egress-settings-form]')) return
    e.preventDefault()
    const form = e.target, err = form.querySelector('[data-egress-settings-error]'), status = form.querySelector('[data-egress-settings-status]')
    const btn = form.querySelector('button.primary')
    err.hidden = true; status.hidden = true; btn.disabled = true
    const f = Object.fromEntries(new FormData(form))
    try {
      const r = await api('/egress/settings', { method: 'PUT', body: JSON.stringify(P9mEgress.settingsBody(f)) })
      const html = P9mEgress.settingsForm(r, await api('/egress/waiting'), { shortName, now: Date.now() })
      P9mMore.draw(document, () => { box.innerHTML = html })
      box.querySelector('[data-egress-firewall]').dataset.key = JSON.stringify(r.firewall ?? null)
      const said = box.querySelector('[data-egress-settings-status]')
      said.textContent = P9mEgress.savedNote(r.failed || []); said.hidden = false
    } catch (x) { err.textContent = x.message; err.hidden = false } finally { btn.disabled = false }
  })
  void loadEgressSettings()
  setInterval(() => { if (!document.hidden) void loadEgressSettings() }, 30_000)
}

// ---------- topbar: the server's places, on every page ----------
async function loadPlaces() {
  try {
    const b = P9mPanel.placesBadge((await api('/me')).server_places)
    const el = $('[data-places]')
    el.hidden = !b
    if (b) { el.textContent = b.text; el.title = b.title; el.className = `places ${b.state}` }
  } catch (e) { if (e.message !== 'signed out') console.error(e) }
}
loadPlaces()
setInterval(() => { if (!document.hidden) loadPlaces() }, 10_000)

if (view === 'mine' || view === 'all') initSandboxes()
if (view === 'overview') initOverview()
if (view === 'tokens') initTokens()
if (view === 'ssh-keys') initSshKeys()
if (view === 'keys') void initKeys()
if (view === 'certificates') initCertificates()
if (view === 'archived') initArchived()
if (view === 'audit') P9mAudit.initPage(document, { api, win: window })
if (view === 'egress') initEgressSettings()
// Settings → Outgoing traffic polls it itself (loadEgressSettings): once every 30 s there too
if (isAdmin && view !== 'egress') { loadAdminWaiting(); setInterval(() => { if (!document.hidden) loadAdminWaiting() }, 30_000) }
