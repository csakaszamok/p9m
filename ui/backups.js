// The Backups page: times in the browser's time zone, which the forms send along; and while something is being done,
// the page again every few seconds. Without JavaScript all of it is in UTC, and says so.
;(() => {
  const EVERY = 5000
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone

  const dayOf = d => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  function said(d) {
    const now = new Date(), yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    const year = d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }
    const day = dayOf(d) === dayOf(now) ? 'today' : dayOf(d) === dayOf(yesterday) ? 'yesterday'
      : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...year })
    return `${day} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
  }

  function localize(root) {
    if (!zone) return
    for (const el of root.querySelectorAll('[data-tz]')) el.value = zone
    for (const el of root.querySelectorAll('[data-zone]')) el.textContent = zone
    for (const el of root.querySelectorAll('time')) el.textContent = said(new Date(el.dateTime))
  }

  const boxes = document.querySelector('[data-boxes]')
  let shown = boxes.innerHTML // as the server sent it
  localize(document)

  // An open form is left alone; an open More (its rows' rest) is no form
  const inUse = () => document.hidden || boxes.querySelector('details[open]:not(.more-rest)') !== null

  /** Each More of the boxes, named by the box it is in (none: around boxes) and its place there */
  function rests() {
    const seen = {}
    return [...boxes.querySelectorAll('.more-rest')].map(d => {
      const box = d.closest('[data-box]')?.dataset.box ?? ''
      seen[box] = (seen[box] ?? 0) + 1
      return [`${box} ${seen[box]}`, d]
    })
  }

  async function look() {
    let busy = true
    try {
      if (!inUse()) {
        const res = await fetch('/backups', { cache: 'no-store', credentials: 'same-origin' })
        const next = new DOMParser().parseFromString(await res.text(), 'text/html').querySelector('[data-boxes]')
        if (!next && res.ok) return location.reload() // signed out meanwhile
        if (next && !inUse()) {
          busy = next.hasAttribute('data-busy')
          if (next.innerHTML !== shown) {
            const open = new Set(rests().filter(([, d]) => d.open).map(([key]) => key))
            shown = boxes.innerHTML = next.innerHTML
            for (const [key, d] of rests()) if (open.has(key)) d.open = true
            localize(boxes)
          }
        }
      }
    } catch { /* the network, or Purgatorium starts again: later */ }
    if (busy) setTimeout(look, EVERY)
  }
  if (boxes.hasAttribute('data-busy')) setTimeout(look, EVERY)
})()
