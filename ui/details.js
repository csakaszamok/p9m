// A sandbox's details as a page of its own over the list: same document, the address is the list's with ?open=<name>, so
// that the browser's Back and Forward, a reload and a link all work. What is drawn is ui/app.js's (show, hide).
// P9mDetails in the browser, module.exports in Node for the tests.
;(function (root) {
  const nameIn = search => new URLSearchParams(search).get('open') || null
  const address = (path, name) => name ? `${path}?open=${encodeURIComponent(name)}` : path

  /**
   * show(name) and hide(name) draw; mayLeave() answers false to stay (something typed). An entry made from the list says
   * so in its state (list): Back then goes back to it. One opened by a link has no list behind it: it turns into the list.
   */
  function pages({ win, show, hide, mayLeave }) {
    const { history, location } = win
    let shown = null, listTop = 0, asking = false
    // While history.back() is on its way (it comes later, as a popstate): an entry added meanwhile would be lost
    let goingBack = null, arrived = () => {}
    const enter = name => {
      if (!shown) listTop = win.scrollY
      shown = name
      const drawn = show(name)
      win.scrollTo(0, 0)
      return drawn
    }
    const exit = () => { const name = shown; shown = null; hide(name); win.scrollTo(0, listTop) }
    /** Whether the page may go. Staying after the browser's Back puts its address back. */
    async function may() {
      if (asking) return false
      asking = true
      try {
        if (await mayLeave()) return true
        if (nameIn(location.search) !== shown) history.pushState({ list: true }, '', address(location.pathname, shown))
        return false
      } finally { asking = false }
    }
    /** Resolves whether it is shown: not when what was typed keeps the other page, or it was left while it loaded. From one sandbox to another Back still gives the list. */
    async function open(name) {
      if (goingBack) await goingBack
      if (shown === name) return true
      if (shown && !await may()) return false
      if (shown) history.replaceState(history.state, '', address(location.pathname, name))
      else history.pushState({ list: true }, '', address(location.pathname, name))
      await enter(name)
      return shown === name
    }
    /** force: without asking */
    async function leave(force = false) {
      if (!shown) return true
      if (!force && !await may()) return false
      exit()
      // Not when the browser's Back was pressed too while it asked
      if (nameIn(location.search)) {
        if (history.state?.list) { goingBack = new Promise(r => { arrived = r }); history.back() }
        else history.replaceState(null, '', location.pathname)
      }
      return true
    }
    /** The address's sandbox. p9m-(new) is a create's placeholder, which only the page that asked for it knew, and only
     * until its answer: such an address is turned into the list's */
    function wanted() {
      const name = nameIn(location.search)
      if (!name?.endsWith(')')) return name
      history.replaceState(null, '', location.pathname)
      return null
    }
    async function moved() {
      goingBack = null
      arrived()
      if (asking || nameIn(location.search) === shown) return
      if (shown && !await may()) return
      const name = wanted()
      if (name) await enter(name)
      else if (shown) exit()
    }
    function start() {
      // The list is scrolled here, once it is drawn again
      history.scrollRestoration = 'manual'
      win.addEventListener('popstate', moved)
      const name = wanted()
      if (name) void enter(name)
    }
    return { open, leave, start, shown: () => shown }
  }

  const api = { nameIn, address, pages }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.P9mDetails = api
})(typeof window !== 'undefined' ? window : globalThis)
