// /activate: a click on Approve or Deny swaps the buttons for a busy one with its data-busy text and the seconds waited
// until the answer comes
// (creating a sandbox takes up to a minute); the hidden field sends the choice the gone button would have
document.querySelectorAll('form[data-activate]').forEach(form => form.addEventListener('submit', e => {
  const b = e.submitter
  if (!b || !b.name) return
  const decision = document.createElement('input')
  decision.type = 'hidden'
  decision.name = b.name
  decision.value = b.value
  form.appendChild(decision)
  // A dropdown among the buttons (/desktop/choose) goes with them: its pick is sent the same way, and an Open
  // (data-busy-pick) says the picked one's busy text
  const actions = form.querySelector('.actions')
  const picks = Array.from(actions.querySelectorAll ? actions.querySelectorAll('select') : [])
  for (const s of picks) {
    const field = document.createElement('input')
    field.type = 'hidden'
    field.name = s.name
    field.value = s.value
    form.appendChild(field)
  }
  let text = b.dataset.busy || 'Working…'
  const picked = picks[0] && picks[0].selectedOptions && picks[0].selectedOptions[0]
  if ('busyPick' in b.dataset && picked && picked.dataset.busy) text = picked.dataset.busy
  const busy = document.createElement('button')
  busy.type = 'button'
  busy.className = 'busy'
  busy.disabled = true
  busy.textContent = text
  actions.replaceChildren(busy)
  // Creating a sandbox takes up to a minute: the seconds waited show that the page is alive (counting up, as nobody
  // can say how long it will take); the next page ends it
  const started = Date.now()
  setInterval(() => { busy.textContent = `${text} ${Math.floor((Date.now() - started) / 1000)} s` }, 1000)
}))

// The confirmation code, selected (for Ctrl+C, when the clipboard is refused or slow to ask) and onto the clipboard
document.querySelectorAll('[data-copy-from]').forEach(copy => copy.addEventListener('click', async () => {
  const el = document.querySelector(copy.dataset.copyFrom)
  if (!el?.textContent) return
  const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r)
  try { await navigator.clipboard.writeText(el.textContent.trim()); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy' }, 1500) } catch {}
}))
