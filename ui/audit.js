// The admin's Audit log page (Settings › Audit log) and a sandbox's Activity in its panel. P9mAudit in the browser,
// module.exports in Node for the tests (the pure parts). An event's content is anyone's (file names, a sandbox's name in a path):
// every value of one goes into the page as text (textContent), never as HTML.
;(function (root) {
  // views: 'show' in the page's address when the looks at the log itself are to be seen (the checkbox)
  const FILTER_KEYS = ['from', 'to', 'actor', 'action', 'target', 'outcome', 'ip', 'views']
  const PAGE = '/settings/audit'
  const ACTIVITY = 10

  /** The filter as a query (no '?'): empty fields left out, values as typed (trimmed); paging or the format after it. */
  function queryOf(filter, extra = {}) {
    const q = new URLSearchParams()
    for (const k of FILTER_KEYS) {
      const v = String(filter?.[k] ?? '').trim()
      if (v) q.set(k, v)
    }
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
    return q.toString()
  }

  /** The page's filter as the API's query: a field matches any part of the value; the looks at the log only when asked for. */
  function apiQuery(filter, extra = {}) {
    const { views, ...rest } = filter
    return queryOf(rest, { match: 'contains', ...(views === 'show' ? {} : { views: 'hide' }), ...extra })
  }

  /** The filter in an address's query: only its keys, the empty ones left out. */
  function filterOf(search) {
    const q = new URLSearchParams(search)
    const f = {}
    for (const k of FILTER_KEYS) {
      const v = (q.get(k) ?? '').trim()
      if (v) f[k] = v
    }
    return f
  }

  const VIA = { 'admin-token': 'admin token', session: 'signed in', 'user-session': "signed in, users' page", 'one-time': 'one-time link' }
  /** Who did it, and how they got in. */
  function whoText(actor) {
    // An admin a sandbox's owner is not told the name of: the API gives the role only
    if (actor && !actor.sub && actor.role === 'admin') return 'an admin'
    if (!actor || !actor.sub) return '—'
    const { sub, via, token_id, scope } = actor
    if (!via) return sub
    if (via === 'token') return `${sub} (token${token_id ? ` ${token_id}` : ''}${scope ? `, for ${scope}` : ''})`
    if (via === 'registry-password') return `${sub} (registry password${scope ? `, ${scope}` : ''})`
    return `${sub} (${VIA[via] || via})`
  }

  const OUTCOME_CLS = { ok: 'ok', denied: 'warn', failed: 'error' }
  const outcomeOf = o => ({ text: String(o ?? ''), cls: OUTCOME_CLS[o] || '' })

  const REASON = { json: 'not a whole event', hash: 'its hash does not match', prev: 'not chained to the line before', seq: 'its seq is out of order' }
  /** GET /audit/verify's answer as one line: { checking } while it runs, { error } when it could not be asked. */
  function chainLine(s) {
    if (s.checking) return { text: 'checking the chain…', cls: 'muted', retry: false }
    if (s.error !== undefined) return { text: `chain not checked: ${s.error}`, cls: 'error', retry: true }
    if (!s.ok) {
      const b = s.broken || {}
      return { text: `chain broken at ${b.file} line ${b.line} (${REASON[b.reason] || b.reason})`, cls: 'error', retry: false }
    }
    if (!s.events) return { text: 'nothing to check yet', cls: 'muted', retry: false }
    if (s.after_prune) return { text: `chain whole from #${s.first_seq} up to #${s.last_seq} ✓ (older events pruned)`, cls: 'ok', retry: false }
    return { text: `chain whole up to #${s.last_seq} ✓`, cls: 'ok', retry: false }
  }

  /** What to say about a GET /audit answer. head is null when the log is off (AUDIT_LOG) and when it cannot be opened: the API does not tell which. */
  function logState(res, filtered) {
    const note = res.head ? null : "The audit log is off (AUDIT_LOG), or it cannot be opened: the server's log says which."
    let empty = null
    if (!res.events.length) empty = filtered || res.head?.seq ? 'Nothing matches this filter.' : note ? null : 'Nothing recorded yet.'
    return { note, empty }
  }

  const targetText = t => !t || !t.name ? '—' : t.owner ? `${t.name} (${t.owner})` : t.name
  // A full sandbox name as the server makes them: anything else gets no link
  const SANDBOX = /^[a-z0-9][a-z0-9_-]{0,127}$/
  /** Where a sandbox target opens: All sandboxes with its panel open (app.js openFromLink); null for anything else. */
  const targetHref = t => t && t.kind === 'sandbox' && typeof t.name === 'string' && SANDBOX.test(t.name) ? `/admin?open=${encodeURIComponent(t.name)}` : null

  const p2 = n => String(n).padStart(2, '0')
  /** In the browser's time zone; the UTC time for the title. */
  function timeOf(at) {
    const d = new Date(at)
    if (isNaN(d.getTime())) return { text: String(at), title: '' }
    return {
      text: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
      title: `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`,
    }
  }

  /** Every field of an event as [name, text]: detail as key: value lines; the ones it does not have left out. */
  function fieldsOf(e) {
    const out = []
    const add = (k, v) => { if (v !== undefined && v !== null && v !== '') out.push([k, String(v)]) }
    add('seq', e.seq); add('at', e.at); add('action', e.action); add('outcome', e.outcome); add('status', e.status); add('channel', e.channel)
    const a = e.actor || {}
    add('actor', a.sub); add('role', a.role); add('via', a.via); add('token', a.token_id); add('scope', a.scope)
    add('ip', e.ip)
    if (e.target) { add('target', [e.target.kind, e.target.name].filter(Boolean).join(' ')); add('owner', e.target.owner) }
    if (e.detail && typeof e.detail === 'object') add('detail', Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join('\n'))
    add('prev', e.prev); add('hash', e.hash)
    return out
  }

  /** A sandbox's Activity: its ten latest events, without the admin's own looks at this list (each is recorded). */
  const activityOf = events => events.filter(e => e.action !== 'sandbox.audit.read').slice(0, ACTIVITY)
  /** Why the list is empty: no event at all, or only those reads; null when it is not. */
  const activityEmpty = events => !events.length ? 'Nothing recorded yet.' : activityOf(events).length ? null : 'No recent activity.'
  /**
   * What a render of the panel shows (loading, events, error) and whether it reads the list. read: it was read (or is
   * being read) since the panel opened; failed: that read's error, kept until Retry (no read by itself while it is open).
   */
  function activityStep({ read, failed, cached }) {
    if (failed) return { show: 'error', fetch: false }
    return { show: cached ? 'events' : 'loading', fetch: !read }
  }
  // In quotes: this sandbox only, not every name with this one in it
  const pageLink = target => `${PAGE}?${queryOf({ target: `"${target}"` })}`

  // ---------- the DOM: built with createElement and textContent only ----------

  function el(doc, tag, props = {}, ...kids) {
    const n = doc.createElement(tag)
    for (const [k, v] of Object.entries(props)) {
      if (k === 'text') n.textContent = v
      else if (k === 'cls') n.className = v
      else n.setAttribute(k, v)
    }
    for (const k of kids) if (k) n.append(k)
    return n
  }

  function outcomeSpan(doc, o) {
    const { text, cls } = outcomeOf(o)
    return el(doc, 'span', { cls: `audit-outcome ${cls}`.trim(), text })
  }

  // The rows and cells say their roles: stacked on a narrow screen (style.css) a browser no longer reads them as a table
  const ROW = { role: 'row' }, CELL = { role: 'cell' }

  function whoCell(doc, e) {
    const td = el(doc, 'td', { ...CELL, text: whoText(e.actor) })
    // Nobody signed in: where it came from is all there is
    if (e.actor?.sub === 'anonymous' && e.ip) td.append(' ', el(doc, 'span', { cls: 'muted', text: e.ip }))
    return td
  }

  /** The target: a sandbox's name is a link to its panel. */
  function targetCell(doc, t) {
    const href = targetHref(t)
    if (!href) return el(doc, 'td', { ...CELL, cls: 'audit-target', text: targetText(t) })
    return el(doc, 'td', { ...CELL, cls: 'audit-target' }, el(doc, 'a', { href, title: 'Open this sandbox', text: targetText(t) }))
  }

  /** A row of the page's table; its time is the button that opens the whole event. */
  function eventRow(doc, e) {
    const t = timeOf(e.at)
    const open = el(doc, 'button', { type: 'button', cls: 'link audit-open', 'aria-expanded': 'false', text: t.text })
    if (t.title) open.title = t.title
    const tr = el(doc, 'tr', { ...ROW, cls: 'audit-row' },
      el(doc, 'td', { ...CELL, cls: 'audit-id', text: e.seq ? `#${e.seq}` : '' }),
      el(doc, 'td', { ...CELL, cls: 'audit-time' }, open),
      whoCell(doc, e),
      el(doc, 'td', { ...CELL, cls: 'audit-action', text: e.action ?? '' }),
      targetCell(doc, e.target),
      el(doc, 'td', CELL, outcomeSpan(doc, e.outcome)))
    tr.auditEvent = e
    return tr
  }

  function detailRow(doc, e) {
    const dl = el(doc, 'dl', { cls: 'audit-fields' })
    for (const [k, v] of fieldsOf(e)) dl.append(el(doc, 'dt', { text: k }), el(doc, 'dd', { cls: k === 'prev' || k === 'hash' ? 'audit-hash' : '', text: v }))
    return el(doc, 'tr', { ...ROW, cls: 'audit-detail' }, el(doc, 'td', { ...CELL, colspan: '6' }, dl))
  }

  function messageRow(doc, text, cls = 'muted') {
    return el(doc, 'tr', { ...ROW, cls: 'audit-message' }, el(doc, 'td', { ...CELL, colspan: '6', cls, text }))
  }

  /** A sandbox's Activity in its panel: two lines an event (time, action, outcome; then who), the link to the rest of the log. */
  function fillActivity(box, events, name) {
    const doc = box.ownerDocument
    const list = activityOf(events)
    const kids = [el(doc, 'h3', { text: 'Activity' })]
    const empty = activityEmpty(events)
    if (empty) kids.push(el(doc, 'p', { cls: 'muted', text: empty }))
    else {
      const ul = el(doc, 'ul', { cls: 'audit-activity-list' })
      for (const e of list) {
        const t = timeOf(e.at)
        const time = el(doc, 'span', { cls: 'audit-time', text: t.text })
        if (t.title) time.title = t.title
        const who = el(doc, 'div', { cls: 'audit-who muted', text: whoText(e.actor) })
        if (e.actor?.sub === 'anonymous' && e.ip) who.append(` ${e.ip}`)
        ul.append(el(doc, 'li', {},
          el(doc, 'div', { cls: 'audit-line' }, time, el(doc, 'span', { cls: 'audit-action', text: e.action ?? '' }), outcomeSpan(doc, e.outcome)),
          who))
      }
      kids.push(ul)
    }
    kids.push(el(doc, 'p', {}, el(doc, 'a', { href: pageLink(name), text: 'All in the audit log' })))
    box.replaceChildren(...kids)
  }

  /** The read failed: the error and a Retry (data-activity-retry, ui/app.js). */
  function activityError(box, message) {
    const doc = box.ownerDocument
    box.replaceChildren(el(doc, 'h3', { text: 'Activity' }),
      el(doc, 'p', { cls: 'error', text: `Could not read it: ${message} ` }, el(doc, 'button', { type: 'button', cls: 'link', 'data-activity-retry': '', text: 'Retry' })))
  }

  /** The page: the filter from the address, the table, then the chain check once (it can be slow on a big log). */
  function initPage(doc, { api, win }) {
    const $ = s => doc.querySelector(s)
    const form = $('[data-audit-filter]'), rows = $('[data-audit-rows]'), older = $('[data-audit-older]')
    const note = $('[data-audit-note]'), chain = $('[data-audit-chain]'), retry = $('[data-audit-retry]')
    let asked = 0, nextBefore = null, filter = {}

    function fillForm(f) {
      for (const k of FILTER_KEYS) {
        const input = form.elements[k]
        if (input.type === 'checkbox') { input.checked = f[k] === input.value; continue }
        // A time from a link, not a day: the date picker would drop it
        if (input.type === 'date' && f[k] && !/^\d{4}-\d{2}-\d{2}$/.test(f[k])) input.type = 'text'
        input.value = f[k] ?? ''
      }
    }
    function exportLinks() {
      for (const a of doc.querySelectorAll('[data-audit-export]')) a.setAttribute('href', `/audit/export?${apiQuery(filter, { format: a.dataset.auditExport })}`)
    }

    async function load(more = false) {
      const mine = ++asked
      older.disabled = true
      if (!more) { nextBefore = null; rows.replaceChildren(messageRow(doc, 'Loading…')) }
      try {
        const res = await api(`/audit?${apiQuery(filter, { before: more ? nextBefore : undefined })}`)
        if (mine !== asked) return
        const { note: said, empty } = logState(res, Object.keys(filter).length > 0)
        note.textContent = said ?? ''
        note.hidden = !said
        if (!more) rows.replaceChildren()
        else for (const r of rows.querySelectorAll('tr.audit-message')) r.remove()
        for (const e of res.events) rows.append(eventRow(doc, e))
        if (empty && !more) rows.append(messageRow(doc, empty))
        nextBefore = res.next_before ?? null
      } catch (e) {
        if (mine !== asked || e.message === 'signed out') return
        if (!more) rows.replaceChildren()
        // Older failing again: one error row, not one more each time
        for (const r of rows.querySelectorAll('tr.audit-message')) r.remove()
        rows.append(messageRow(doc, e.message, 'error'))
      } finally {
        if (mine === asked) { older.hidden = nextBefore === null; older.disabled = false }
      }
    }

    function showChain(state) {
      const { text, cls, retry: again } = chainLine(state)
      chain.textContent = text
      chain.className = `audit-chain ${cls}`
      retry.hidden = !again
    }
    async function check() {
      showChain({ checking: true })
      try { showChain(await api('/audit/verify')) } catch (e) { if (e.message !== 'signed out') showChain({ error: e.message }) }
    }

    function apply(f, push) {
      filter = f
      fillForm(f)
      exportLinks()
      if (push) {
        const q = queryOf(f)
        win.history.pushState(null, '', q ? `${PAGE}?${q}` : PAGE)
      }
      return load()
    }

    form.addEventListener('submit', e => {
      e.preventDefault()
      const f = {}
      for (const k of FILTER_KEYS) {
        const input = form.elements[k]
        f[k] = input.type === 'checkbox' && !input.checked ? '' : input.value
      }
      void apply(filterOf(queryOf(f)), true)
    })
    form.elements.views.addEventListener('change', () => form.requestSubmit())
    $('[data-audit-clear]').addEventListener('click', () => void apply({}, true))
    win.addEventListener('popstate', () => void apply(filterOf(win.location.search), false))
    older.addEventListener('click', () => void load(true))
    retry.addEventListener('click', () => void check())
    // A row opens its whole event below it, and closes it again
    rows.addEventListener('click', e => {
      if (e.target.closest('a') || (!e.target.closest('button') && String(win.getSelection?.() ?? ''))) return
      const tr = e.target.closest('tr.audit-row'); if (!tr) return
      const button = tr.querySelector('.audit-open')
      const open = tr.nextElementSibling?.classList.contains('audit-detail')
      if (open) tr.nextElementSibling.remove()
      else tr.after(detailRow(doc, tr.auditEvent))
      button.setAttribute('aria-expanded', String(!open))
    })

    // The table first, then the chain: never again on a filter change
    void apply(filterOf(win.location.search), false).then(check)
  }

  const api = { FILTER_KEYS, queryOf, apiQuery, filterOf, whoText, outcomeOf, chainLine, logState, targetText, targetHref, timeOf, fieldsOf, activityOf, activityEmpty, activityStep, pageLink, fillActivity, activityError, initPage, eventRow, detailRow, messageRow }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mAudit = api
})(typeof window !== 'undefined' ? window : globalThis)
