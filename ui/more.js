// Long lists show their first rows and a More button. A list says so itself: data-more="<key>" and
// data-more-what="<what its rows are>" on the element whose children are the rows; data-keep on a row that is shown
// wherever it is, data-more-skip on a child that is no row. Every row stays in the page, those over are only hidden,
// so what acts on all of a list still does. P9mMore in the browser, module.exports in Node (the tests, and the pages
// made on the server).
;(function (root) {
  const STEP = 20, FEW = 5

  /**
   * keep: for each row, whether it is shown wherever it is. The first `limit` rows and the kept ones are shown; all of
   * them when only FEW would stay hidden. next: how many a click adds, upTo: the limit after it.
   */
  function pick(keep, limit = STEP) {
    const hiddenAt = l => {
      const n = keep.filter((k, i) => !k && i >= l).length
      return n > FEW ? n : 0
    }
    const hidden = hiddenAt(limit)
    let upTo = limit + STEP
    while (hidden && hiddenAt(upTo) === hidden) upTo += STEP
    return { shown: keep.map((k, i) => !hidden || k || i < limit), hidden, next: hidden && hidden - hiddenAt(upTo), upTo }
  }
  /** "waiting addresses" → "waiting address": the plurals the lists use */
  const singular = what => what.replace(/ies$/, 'y').replace(/(ss|x)es$/, '$1').replace(/([^s])s$/, '$1')
  const counted = (n, what) => `${n} ${n === 1 ? singular(what) : what}`
  const counting = (n, what) => `${n} more ${n === 1 ? singular(what) : what}`
  /** The button's name: it begins with what the button reads */
  const label = (what, p) => `More (${p.hidden}): show ${counting(p.next, what)}`

  /**
   * A page made on the server: the rest of a long list in a <details>, all of it at once, opened without script. Open, it
   * reads Less (style.css shows one of the two). wrap: rows → the list
   */
  function details(items, what, wrap, keep = () => false) {
    const p = pick(items.map((item, i) => !!keep(item, i)))
    if (!p.hidden) return wrap(items.join(''))
    const part = shown => items.filter((_, i) => p.shown[i] === shown).join('')
    return `${wrap(part(true))}<details class="more-rest"><summary><span class="when-closed">More (${p.hidden})<span class="sr-only">: show ${counting(p.hidden, what)}</span></span><span class="when-open">Less<span class="sr-only">: hide ${counted(p.hidden, what)}</span></span></summary>${wrap(part(false))}</details>`
  }

  // ---------- in the page ----------

  // Each list's limit, where its next click takes it, and what it had when first seen; forgotten with the page
  const limits = new Map(), ups = new Map(), firsts = new Map()
  /**
   * The button that had the focus when its list was drawn anew, until it is there again. Not for long: a list that is
   * gone for good must not take the focus at some later refresh
   */
  let wanted = null
  const WAIT = 3000
  /** Where More put the focus, last */
  let landed = null

  const rowsOf = list => [...list.children].filter(r => !r.hasAttribute('data-more-skip'))
  const listsOf = doc => [...doc.querySelectorAll('[data-more]')]
  const buttonOf = (doc, key) => [...doc.querySelectorAll('[data-more-btn]')].find(b => b.dataset.moreBtn === key)
  const mustShow = (row, doc) => row.hasAttribute('data-keep') || row.contains(doc.activeElement) || !!row.querySelector('details[open]')
  /** What the button comes after: the list, or the table (and its scrolling box) its rows are in */
  function host(list) {
    const el = list.tagName === 'TBODY' ? list.closest('table') : list
    return el.parentElement.classList.contains('ov-tablewrap') ? el.parentElement : el
  }

  const nowhere = doc => !doc.activeElement || doc.activeElement === doc.body
  /** The focus on a row, never on what acts: on the link that opens its page, else on the row itself */
  function land(row) {
    let at = row.querySelector('a[data-open]')
    if (!at) { at = row; at.setAttribute('tabindex', '-1') }
    at.focus({ preventScroll: true })
    landed = at
  }

  function applyOne(doc, list, clicked = false) {
    const { more: key, moreWhat: what } = list.dataset
    const rows = rowsOf(list)
    const p = pick(rows.map(r => mustShow(r, doc)), limits.get(key))
    ups.set(key, p.upTo)
    rows.forEach((r, i) => { if (r.hidden === p.shown[i]) r.hidden = !p.shown[i] })
    const after = host(list)
    let button = after.nextElementSibling?.dataset.moreBtn === key ? after.nextElementSibling : null
    if (!p.hidden) {
      // The list shrank under the button that had the focus: on to a row, and nothing is waited for
      const had = !!button && doc.activeElement === button
      button?.remove()
      if (!clicked && rows.length && (had || (wanted?.key === key && Date.now() <= wanted.until && nowhere(doc)))) { wanted = null; land(rows[rows.length - 1]) }
      return
    }
    if (!button) {
      button = doc.createElement('button')
      button.type = 'button'
      button.className = 'more'
      button.setAttribute('data-more-btn', key)
      after.after(button)
    }
    button.textContent = `More (${p.hidden})`
    button.setAttribute('aria-label', label(what, p))
  }

  /** Shows of each list what its limit says, with its button under it. */
  function apply(doc) {
    for (const list of listsOf(doc)) applyOne(doc, list)
    if (!wanted) return
    // Gone to something else meanwhile: the focus is not taken from it
    if (!nowhere(doc) || Date.now() > wanted.until) wanted = null
    else {
      const button = buttonOf(doc, wanted.key)
      if (button) { button.focus({ preventScroll: true }); wanted = null }
    }
  }

  /** Draws a list anew (fn) and hides what is over, before the browser paints; the button keeps the focus it had. */
  function draw(doc, fn) {
    const at = doc.activeElement?.dataset?.moreBtn
    if (at) wanted = { key: at, until: Date.now() + WAIT }
    fn()
    apply(doc)
  }

  /** A click on More. When all are shown the button goes, and the focus with it: on to the first row it showed. */
  function more(doc, key) {
    const list = listsOf(doc).find(l => l.dataset.more === key)
    if (!list) return
    const hidden = rowsOf(list).filter(r => r.hidden)
    limits.set(key, ups.get(key))
    wanted = null
    applyOne(doc, list, true)
    if (!buttonOf(doc, key) && hidden.length) land(hidden[0])
  }

  /**
   * A held Enter is one press: its repeats would click on through the list, and then what the focus is put on. keydown.
   */
  function held(e) {
    if (e.key === 'Enter' && e.repeat && (e.target?.dataset?.moreBtn || (landed && e.target === landed))) e.preventDefault()
  }

  /** Of these ids, those the list did not have when it was first seen: added since, so not to be hidden */
  function newcomers(key, ids) {
    if (!firsts.has(key)) firsts.set(key, new Set(ids))
    return new Set(ids.filter(id => !firsts.get(key).has(id)))
  }

  /** A new filter or sort: from the top again */
  const reset = key => { limits.delete(key) }
  /** Lists of a page left: which(key) says which */
  const forget = which => { for (const map of [limits, firsts]) for (const key of map.keys()) if (which(key)) map.delete(key) }

  const api = { pick, label, details, apply, draw, more, held, newcomers, reset, forget }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else {
    root.P9mMore = api
    root.document.addEventListener('click', e => {
      const b = e.target.closest?.('button[data-more-btn]')
      if (b) more(root.document, b.dataset.moreBtn)
    })
    root.document.addEventListener('keydown', held)
  }
})(typeof window !== 'undefined' ? window : globalThis)
