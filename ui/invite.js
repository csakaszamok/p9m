// /invite#<code>: gives the certificate of an invitation link, once. The code is after the #, so that no server on the way
// sees it in an address; it goes out in a POST only.
;(function () {
  const $ = s => document.querySelector(s)
  const KEY = 'p9m-invite'
  // A phone may drop this page while its Settings app is open: the tab keeps what it was given, for an hour at most
  const KEEP_MS = 3600_000

  /** An iPad says it is a Mac, with a touch screen */
  function deviceOf(ua, touch) {
    if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) return 'iphone'
    return /Android/.test(ua) ? 'android' : /Macintosh/.test(ua) ? 'mac' : 'windows'
  }

  function choose(device) {
    document.querySelectorAll('[data-steps]').forEach(e => { e.hidden = e.dataset.steps !== device })
    document.querySelectorAll('[data-device]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.device === device)))
  }

  async function post(path, code) {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(body.error || 'The server does not answer. Try again in a minute.'), { status: res.status })
    return body
  }

  const forget = () => { try { sessionStorage.removeItem(KEY) } catch {} }
  const keep = (code, given) => { try { sessionStorage.setItem(KEY, JSON.stringify({ code, given, at: Date.now() })) } catch {} }
  function kept(code) {
    try {
      const k = JSON.parse(sessionStorage.getItem(KEY))
      if (k && k.code === code && Date.now() - k.at < KEEP_MS && k.at <= Date.now()) return k.given
    } catch {}
    forget()
    return null
  }

  const whose = i => {
    $('[data-invite-state]').textContent = i.program ? `For the program “${i.name}”, which works in ${i.sandbox}.` : i.sandbox ? `For the device “${i.name}”: it opens the apps of ${i.sandbox}.` : `For the device “${i.name}” of ${i.owner}.`
    // A program's is a file to put beside it: nothing is installed
    $('[data-invite-devices]').hidden = !!i.program
    $('[data-invite-install]').hidden = !!i.program
    $('[data-invite-program]').open = !!i.program
    if (i.program) document.querySelectorAll('[data-steps]').forEach(e => { e.hidden = true })
  }
  let given = null
  function show(g) {
    given = g
    whose(g)
    $('[data-invite-password]').textContent = g.password
    $('[data-invite-before]').hidden = true
    $('[data-invite-after]').hidden = false
    $('[data-invite]').hidden = false
  }
  function over(text) {
    $('[data-invite]').hidden = true
    $('[data-invite-state]').textContent = text
  }
  const OVER = ' Ask the administrator of this server for a new one. If it was used and not by you, tell them: they can revoke that certificate.'
  function failed(e) {
    if (e.status === 410) return over(`${e.message}.${OVER}`)
    const err = $('[data-invite-error]')
    // It may have been made all the same, and the answer lost on the way
    err.textContent = `${e.status ? e.message : 'The server does not answer.'} If the link says after this that it was used, ask the administrator for a new one.`
    err.hidden = false
    $('[data-invite]').hidden = false
  }

  async function start() {
    const code = location.hash.slice(1)
    if (!code) return over('This link is not whole: open it again as you got it.')
    choose(deviceOf(navigator.userAgent, navigator.maxTouchPoints || 0))
    const had = kept(code)
    if (had) return show(had)
    try {
      whose(await post('/invite/look', code))
      $('[data-invite]').hidden = false
    } catch (e) {
      if (e.status === 410) failed(e)
      else over(e.status ? e.message : 'The server does not answer. Try again in a minute.')
    }
  }

  $('[data-invite-devices]').addEventListener('click', e => { if (e.target.dataset.device) choose(e.target.dataset.device) })
  $('[data-invite-get]').addEventListener('click', async e => {
    // Two clicks would lose the certificate: the second finds the link used
    const b = e.target, code = location.hash.slice(1)
    b.disabled = true
    b.textContent = 'Making it…'
    $('[data-invite-error]').hidden = true
    try {
      const g = await post('/invite', code)
      keep(code, g)
      show(g)
    } catch (err) {
      failed(err)
    } finally {
      b.disabled = false
      b.textContent = 'Get the certificate'
    }
  })
  $('[data-invite-copy]').addEventListener('click', async e => {
    try {
      await navigator.clipboard.writeText(given.password)
      e.target.textContent = 'Copied'
    } catch { getSelection().selectAllChildren($('[data-invite-password]')) }
  })
  function save(name, content, type) {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([content], { type }))
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    // Safari asks first whether to download it, and reads it only then
    setTimeout(() => URL.revokeObjectURL(a.href), 10 * 60_000)
  }
  $('[data-invite-download]').addEventListener('click', () => save(P9mPanel.certificateFile(given.name), Uint8Array.from(atob(given.file), ch => ch.charCodeAt(0)), 'application/x-pkcs12'))
  $('[data-invite-pem]').addEventListener('click', () => {
    save(P9mPanel.certificateFile(given.name).replace(/\.p12$/, '.pem'), given.pem, 'application/x-pem-file')
    // Nothing is left to install: a key without a password does not stay in the tab
    if (given.program) forget()
  })
  $('[data-invite-done]').addEventListener('click', () => {
    forget()
    const of = given.sandbox, at = given.opens || location.origin
    given = null
    $('[data-invite-password]').textContent = ''
    over(`Almost done. Close the browser with all its windows. Then open ${of ? 'the address of the app you were given' : at} again: the browser asks which certificate to use, choose the new one. You can delete the file you downloaded.`)
  })
  // Another invitation opened in the same tab
  window.addEventListener('hashchange', () => location.reload())
  start()
})()
