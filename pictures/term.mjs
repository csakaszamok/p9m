// The terminal videos: real commands in a real bash, typed into a drawn terminal; the agent's is the run of October
// 2026, drawn again (its words and times), with today's names
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
const url = 'http://p9m.lvh.me'
const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP}`] })
const user = await browser.newContext()
await user.addCookies([{ name: 'p9m_session', value: process.env.SESSION, url }])
const api = (m, p, data) => user.request.fetch(`${url}${p}`, { method: m, data, headers: { Origin: url }, timeout: 200000 })
const made = await api('POST', '/tokens', { name: 'demo' })
const { token } = await made.json()
console.log('token', made.status())
const sleep = ms => new Promise(r => setTimeout(r, ms))

const HTML = `<!doctype html><style>
html,body{margin:0;height:100%;background:#0b090c}
#w{position:absolute;left:21px;top:21px;width:918px;height:528px;box-sizing:border-box;background:#131213;border:1px solid #2a282a;border-radius:8px;overflow:hidden;box-shadow:0 12px 30px #0008}
#b{height:26px;background:#1c1b1c;border-bottom:1px solid #2a282a;display:flex;align-items:center;gap:6px;padding-left:10px;font:10px Inter,sans-serif;color:#9a9a9a}
#b i{width:9px;height:9px;border-radius:50%} #b span{margin-left:10px}
#s{position:absolute;inset:27px 0 0;overflow:hidden}
#t{margin:0;padding:14px 16px;font:600 13.9px/21.4px "JetBrains Mono",monospace;font-variant-ligatures:none;color:#eee;white-space:pre-wrap;word-break:break-all}
.p{color:#ea6a2c}.c{color:#777;font-weight:500}.g{color:#5fb878}.v{color:#8d8bd8}.d{color:#777}b{font-weight:800;color:#fff}
#k{display:inline-block;width:8.4px;height:20px;background:#e8e8f0;vertical-align:top}
#q{position:absolute;right:18px;bottom:18px;padding:8px 14px 8px 18px;border-radius:7px;background:#ea580c;color:#fff;font:700 23px/1.1 Inter,"Noto Color Emoji",sans-serif;font-variant-numeric:tabular-nums}
</style><div id=w><div id=b><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span></span></div><div id=s><pre id=t></pre></div><div id=q hidden></div></div>`

async function film(name, title, run) {
  const page = await browser.newPage({ viewport: { width: 960, height: 570 } })
  await page.setContent(HTML)
  await page.evaluate(title => {
    document.querySelector('#b span').textContent = title
    const t = document.querySelector('#t'), q = document.querySelector('#q'), k = Object.assign(document.createElement('span'), { id: 'k' })
    t.append(k)
    window.put = (text, cls) => { const e = document.createElement(cls === 'b' ? 'b' : 'span'); if (cls) e.className = cls; e.textContent = text; k.before(e); document.querySelector('#s').scrollTop = 1e6 }
    window.cursor = on => { k.style.display = on ? '' : 'none' }
    let go = null
    const show = s => { q.hidden = false; q.textContent = `⏱️ ${s.toFixed(1)} s` }
    window.clock = { go: () => { const t0 = performance.now(); go = setInterval(() => show((performance.now() - t0) / 1000), 100); show(0) }, at: s => { clearInterval(go); show(s) } }
  }, title)
  await page.evaluate(() => document.fonts.ready)
  const dir = `/out/${name}`
  fs.mkdirSync(dir, { recursive: true })
  const frames = [], writes = []
  const cdp = await page.context().newCDPSession(page)
  cdp.on('Page.screencastFrame', f => {
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
    const file = `f${String(frames.length).padStart(5, '0')}.png`
    frames.push({ file, t: f.metadata.timestamp })
    writes.push(fs.promises.writeFile(`${dir}/${file}`, Buffer.from(f.data, 'base64')))
  })
  await cdp.send('Page.startScreencast', { format: 'png', maxWidth: 960, maxHeight: 570, everyNthFrame: 1 })
  const put = (t, c) => page.evaluate(([t, c]) => window.put(t, c), [t, c])
  const type = async (t, ms) => { for (const ch of t) { await put(ch); await sleep(ms) } }
  const cursor = on => page.evaluate(on => window.cursor(on), on)
  const clock = { go: () => page.evaluate(() => window.clock.go()), at: s => page.evaluate(s => window.clock.at(s), s) }
  await sleep(700)
  await run({ put, type, cursor, clock })
  await sleep(3500)
  const end = Date.now() / 1000
  await cdp.send('Page.stopScreencast')
  await Promise.all(writes)
  await page.screenshot({ path: `/out/shots/${name}-end.png` })
  fs.writeFileSync(`${dir}/list.txt`, frames.map((f, i) => `file ${f.file}\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? end) - f.t).toFixed(4)}`).join('\n') + `\nfile ${frames.at(-1).file}\n`)
  console.log(name, 'frames', frames.length, (end - frames[0].t).toFixed(1), 's')
  await page.close()
}

/** One bash for all of a film's commands: what they print goes to the terminal as it comes; seconds it took */
function shell(put) {
  const sh = spawn('bash', ['--norc'], { env: { ...process.env, P9M_TOKEN: token } })
  let ended = null, chain = Promise.resolve(), said = ''
  const out = d => { let s = String(d); said += s; const at = s.indexOf('\x01'); if (at >= 0) s = s.slice(0, at); if (s) chain = chain.then(() => put(s)); if (at >= 0) ended?.() }
  sh.stdout.on('data', out); sh.stderr.on('data', out)
  return {
    run: async cmd => { const t = Date.now(); said = ''; const done = new Promise(r => { ended = r }); sh.stdin.write(`{ ${cmd}\n} 2>&1; printf '\\x01'\n`); await done; const s = (Date.now() - t) / 1000; await chain; console.log(cmd.slice(0, 60), '->', s, said.replace('\x01', '').slice(-400)); return s },
    end: () => sh.stdin.end(),
  }
}
async function command(t, sh, cmd, { ms = 22, timed = false } = {}) {
  await t.put('$ ', 'p'); await t.type(cmd, ms); await sleep(300)
  await t.put('\n'); await t.cursor(false)
  if (timed) await t.clock.go()
  const s = await sh.run(cmd)
  if (timed) await t.clock.at(s)
  await t.cursor(true)
}
const fresh = async () => { console.log('delete shop', (await api('DELETE', '/sandboxes/p9m-shop')).status()); await sleep(15000) }
const APP = 'http://shop-inner-http-echo-port5678.lvh.me/'

await fresh()
await film('api-curl', 'Purgatorium API: create a sandbox with curl', async t => {
  const sh = shell(t.put)
  await t.put('# a local test stack\n', 'c')
  await command(t, sh, `time curl -s -X POST ${url}/sandboxes -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{"name":"shop","template":"starter"}' | grep -o '"tunnel_urls":[^]]*]'`, { timed: true })
  await t.put('\n'); await sleep(600)
  await command(t, sh, `curl -s ${APP}`, { ms: 30 })
  await t.put('\n\n'); await t.put('$ ', 'p'); sh.end()
})
await fresh()
await film('mcp-rpc', 'Purgatorium MCP server, called with curl (JSON-RPC)', async t => {
  const sh = shell(t.put)
  await t.put('# MCP is JSON-RPC over HTTP: any client, even curl, can call it\n', 'c')
  await command(t, sh, `mcp() { curl -s ${url}/mcp -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$1"; }`, { ms: 14 })
  await command(t, sh, `mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -o '"name":"[a-z_]*_sandbox"'`)
  await t.put('\n'); await sleep(900)
  await command(t, sh, `time mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_sandbox","arguments":{"name":"shop","template":"starter"}}}' | sed 's/\\\\"/"/g' | grep -o '"tunnel_urls":[^]]*]'`, { timed: true, ms: 18 })
  await t.put('\n'); await sleep(600)
  await command(t, sh, `curl -s ${APP}`, { ms: 30 }); sh.end()
})
await film('mcp-agent', 'Claude Code + the Purgatorium MCP server', async t => {
  await t.put('$ ', 'p'); await t.type('claude', 60); await sleep(300); await t.put('\n')
  await t.put('> ', 'v'); await t.type('Create a sandbox called shop on Purgatorium, check that its app answers (curl -sk), and give me the link.', 24)
  await sleep(300); await t.put('\n'); await t.cursor(false); await t.clock.go()
  const t0 = Date.now(), at = async s => { await sleep(Math.max(0, t0 + s * 1000 - Date.now())) }
  const AT = [4.2, 11.3, 12.6, 13.7, 14.9] // of the old video
  await at(AT[0]); await t.put('\n'); await t.put('● ', 'p'); await t.put('p9m', 'b'); await t.put(' · '); await t.put('create_sandbox', 'b'); await t.put('({"name":"shop"})\n')
  await at(AT[1]); await t.put('  └ ', 'd'); await t.put('p9m-shop created · app: shop-inner-http-echo-port5678.lvh.me\n    (+ Docker certificates and an SSH key, not shown)\n')
  await at(AT[2]); await t.put('\n'); await t.put('● ', 'g'); await t.put('Sandbox created. Now checking that the app responds.\n')
  await at(AT[3]); await t.put('\n'); await t.put('● ', 'p'); await t.put('Bash', 'b'); await t.put('(curl -sk -o /dev/null -w "HTTP %{http_code}\\n" https://shop-inner-http-echo-port5678.lvh.me/ ; curl -sk https://shop-inner-http-echo-port5678.lvh.me/ | head -c 500)\n')
  await at(AT[4]); await t.put('  └ ', 'd'); await t.put('HTTP 200\n    hello p9m-shop\n')
  await at(16.1); await t.put('\n'); await t.put('● ', 'g'); await t.put('Sandbox '); await t.put('p9m-shop', 'b'); await t.put(' is up and its app responds (HTTP 200, "hello p9m-shop").\n\nLink: https://shop-inner-http-echo-port5678.lvh.me\n')
  await at(16.4); await t.clock.at(16.4); await t.put('$ ', 'p')
})
await browser.close()
