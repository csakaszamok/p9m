// A browser's terminal without a browser, for the end-to-end scripts. Run in the web's container, which has ws:
//   docker compose exec -T p9m node -e "$(cat tests/terminal-client.cjs)" <api> <sandbox> <container|-> <mark> <hold s|lost> <<<"$cookie"
// It runs a command in the shell, presses keys and times their echo, then leaves `sleep <mark>` running. Its lines:
// ECHO <median ms> <95th percentile ms>, READY, and with lost: LOST <what the terminal said last>, once that ended.
const { WebSocket } = require('ws')
const [api, name, container, mark, end] = process.argv.slice(1)
const KEYS = 40
const { host, origin } = new URL(api)
const fail = why => { console.log(`FAILED ${why}`); process.exit(1) }
let cookie = ''
process.stdin.on('data', c => { cookie += c }).on('end', () => {
  const query = container === '-' ? '' : `?container=${encodeURIComponent(container)}`
  const ws = new WebSocket(`ws://127.0.0.1:3000/sandboxes/${name}/terminal${query}`, { origin, headers: { host, cookie: cookie.trim() } })
  let shown = '', said = '', waiting = null, ready = false
  const look = () => { if (waiting && shown.includes(waiting.text)) { const w = waiting; waiting = null; clearTimeout(w.timer); w.done() } }
  const sees = (text, ms) => new Promise(done => {
    waiting = { text, done, timer: setTimeout(() => fail(`no "${text}" in ${ms / 1000} s; shown: ${JSON.stringify(shown.slice(-300))} ${said}`), ms) }
    look()
  })
  const type = data => ws.send(JSON.stringify({ type: 'input', data }))
  const wait = ms => new Promise(r => setTimeout(r, ms))
  ws.on('unexpected-response', (_req, res) => fail(`the terminal is refused: ${res.statusCode} ${res.statusMessage}`))
  ws.on('error', err => { if (!ready) fail(err.message) })
  ws.on('close', () => {
    if (!ready) fail(`the terminal closed: ${said}`)
    if (end === 'lost') { console.log(`LOST ${said}`); process.exit(0) }
  })
  let connected
  const open = new Promise(r => { connected = r })
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString())
    if (m.type === 'output') { shown += m.data; look() }
    else { said = `${m.type} ${m.text ?? m.code ?? ''}`; if (m.text === 'connected') connected() }
  })
  void (async () => {
    const slow = setTimeout(() => fail(`not connected in 60 s: ${said}`), 60_000)
    await open
    clearTimeout(slow)
    // What is typed is shown too: only what the shell made of it counts
    type('echo is-$((40+2))\r')
    await sees('is-42', 20_000)
    await wait(300)
    const took = []
    for (let i = 0; i < KEYS; i++) {
      shown = ''
      const from = performance.now()
      type('x')
      await sees('x', 10_000)
      took.push(performance.now() - from)
    }
    took.sort((a, b) => a - b)
    console.log(`ECHO ${took[KEYS / 2].toFixed(1)} ${took[Math.floor(KEYS * 0.95)].toFixed(1)}`)
    type(`\x15sleep ${mark}\r`)
    await wait(1000)
    ready = true
    console.log('READY')
    // As a closed tab: no word to the shell
    if (end !== 'lost') setTimeout(() => { ws.terminate(); process.exit(0) }, Number(end) * 1000)
    else setTimeout(() => fail('the terminal is still open after 120 s'), 120_000)
  })()
})
