import { chromium } from 'playwright'
import fs from 'node:fs'
const url = 'http://p9m.lvh.me'
const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP}`] })
const context = async (o = {}) => {
  const c = await browser.newContext({ viewport: { width: 1280, height: 760 }, colorScheme: 'dark', ...o })
  if (!o.admin) await c.addCookies([{ name: 'p9m_session', value: process.env.SESSION, url }])
  return c
}
const ctx = await context()
const note = (...a) => console.log(...a)
note('view', (await ctx.request.put(`${url}/me/view`, { data: { view: 'advanced' }, headers: { Origin: url } })).status())

// The mouse, the stopwatch, and a plain text app made legible: drawn into the page, in the top layer (over dialogs)
await ctx.addInitScript(() => {
  const app = !location.host.startsWith('p9m.')
  const css = `#rec-dot,#rec-clock{position:fixed;margin:0;border:0;inset:auto;pointer-events:none;overflow:visible}
    #rec-dot{width:18px;height:18px;border-radius:50%;background:#f5e9e2;box-shadow:0 0 0 2px #0006;transition:transform .12s}
    #rec-clock{right:24px;bottom:24px;padding:10px 24px;border-radius:10px;background:#ea580c;color:#fff;font:700 32px/1.25 Inter,sans-serif;font-variant-numeric:tabular-nums}`
  const appCss = `html{background:#0f0f10!important;color:#eee}body{margin:0!important;height:100vh;display:grid;place-items:center}pre{font:64px "JetBrains Mono",monospace!important;color:#eee!important}`
  let dot, clock, t0 = null
  const put = () => { for (const el of [dot, clock]) if (el?.isConnected) { try { el.hidePopover() } catch {} if (el === dot || el.textContent) el.showPopover() } }
  const start = () => {
    const st = document.createElement('style'); st.textContent = css + (app ? appCss : ''); document.documentElement.append(st)
    dot = Object.assign(document.createElement('div'), { id: 'rec-dot', popover: 'manual' })
    clock = Object.assign(document.createElement('div'), { id: 'rec-clock', popover: 'manual' })
    document.body.append(dot, clock)
    if (app) dot.remove(); else put()
    new MutationObserver(m => { if (m.some(x => x.target.tagName === 'DIALOG')) put() }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] })
  }
  if (document.body) start(); else new MutationObserver((_, o) => { if (document.body) { o.disconnect(); start() } }).observe(document, { childList: true, subtree: true })
  addEventListener('mousemove', e => { if (dot) dot.style.transform = `translate(${e.clientX - 9}px,${e.clientY - 9}px)`, dot.style.left = dot.style.top = '0' }, true)
  addEventListener('click', e => e.target.closest?.('a[target]')?.removeAttribute('target'), true)
  const show = s => { const first = !clock.textContent; clock.textContent = `${s.toFixed(1)} s`; if (first) put() }
  window.__clock = { go: () => { t0 = performance.now(); const f = () => { if (t0 !== null) { show((performance.now() - t0) / 1000); setTimeout(f, 100) } }; f() }, at: show }
})

const page = await ctx.newPage()
const errors = []
page.on('pageerror', e => errors.push(e.message))
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
let mx = 900, my = 400
const move = async (x, y, ms = 500) => {
  const n = Math.round(ms / 25), x0 = mx, y0 = my
  for (let i = 1; i <= n; i++) { const p = i / n, e = p * p * (3 - 2 * p); await page.mouse.move(x0 + (x - x0) * e, y0 + (y - y0) * e); await page.waitForTimeout(16) }
  mx = x; my = y
}
const to = async (sel, ms) => { const b = await page.locator(sel).first().boundingBox(); await move(b.x + Math.min(b.width / 2, 200), b.y + b.height / 2, ms) }
const click = async (sel, ms) => { await to(sel, ms); await page.mouse.down(); await page.waitForTimeout(60); await page.mouse.up() }
const shot = (n, o = {}) => page.screenshot({ path: `/out/shots/${n}.png`, ...o })

await page.goto(url)
await page.waitForFunction(() => !/Loading/.test(document.querySelector('[data-rows]')?.innerText ?? 'Loading'))
await page.mouse.move(mx, my)
await page.waitForTimeout(500)

// The recording: the browser's own frames, each with its time
const frames = [], writes = []
const cdp = await ctx.newCDPSession(page)
cdp.on('Page.screencastFrame', f => {
  cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
  const file = `f${String(frames.length).padStart(5, '0')}.png`
  frames.push({ file, t: f.metadata.timestamp })
  writes.push(fs.promises.writeFile(`/out/frames/${file}`, Buffer.from(f.data, 'base64')))
})
const cast = () => cdp.send('Page.startScreencast', { format: 'png', maxWidth: 1280, maxHeight: 760, everyNthFrame: 1 })
await cast()
await page.waitForTimeout(1000)
await click('[data-new]')
await page.waitForFunction(() => document.querySelector('[data-runtimes] option') && document.querySelector('[data-templates] option'))
await page.waitForTimeout(700)
await page.locator('[data-new-form] input[name=name]').pressSequentially('shop', { delay: 110 })
await page.waitForTimeout(300)
await to('[data-templates]', 400)
await page.selectOption('[data-templates]', 'starter')
await page.waitForTimeout(800)
await to('[data-new-form] button[value=create]', 400)
await page.waitForTimeout(150)
const t0 = Date.now()
await page.evaluate(() => window.__clock.go())
await page.mouse.down(); await page.mouse.up()
const secs = () => ((Date.now() - t0) / 1000).toFixed(1)
const link = '[data-panel] a[href*="http-echo"]:has-text("open")'
await page.waitForSelector(link, { timeout: 60000 }).catch(() => {})
note('link after', secs())
const href = await page.getAttribute(link, 'href', { timeout: 1000 }).catch(() => null)
note('href', href)
await page.waitForFunction(() => document.querySelector('[data-panel] td .ok'), null, { timeout: 60000 }).catch(() => note('no check mark'))
note('answers after', secs())
await click(link, 450)
await page.waitForFunction(() => !location.host.startsWith('p9m.') && /hello/.test(document.body?.innerText ?? ''), null, { timeout: 60000 })
const total = Number(secs())
await page.evaluate(s => window.__clock.at(s), total)
note('app after', total, await page.evaluate(() => document.body.innerText))
await cast().catch(() => {})
await page.waitForTimeout(3500)
const end = Date.now() / 1000
await cdp.send('Page.stopScreencast').catch(() => {})
await Promise.all(writes)
await shot('app-end')
note('frames', frames.length, (end - frames[0].t).toFixed(1), 's')
fs.writeFileSync('/out/frames/list.txt', frames.map((f, i) => `file ${f.file}\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? end) - f.t).toFixed(4)}`).join('\n') + `\nfile ${frames.at(-1).file}\n`)
note('script errors', JSON.stringify(errors))
await page.close()

// The pictures: without the drawn mouse
const still = async (o, f) => {
  const c = await context(o)
  const p = await c.newPage()
  if (o.admin) {
    await p.goto(`${url}/login`)
    await p.fill('input[name=username]', 'admin'); await p.fill('input[name=password]', process.env.P9M_PASSWORD)
    await p.click('button.primary.wide'); await p.waitForSelector('[data-new]')
  }
  const bad = []
  p.on('pageerror', e => bad.push(e.message)); p.on('console', m => { if (m.type() === 'error') bad.push(m.text()) })
  try { await f(p, (n, so = {}) => p.screenshot({ path: `/out/shots/${n}.png`, ...so })) } catch (e) { note('FAILED', e.message.slice(0, 400)); await p.screenshot({ path: `/out/shots/failed-${Date.now()}.png` }) }
  if (bad.length) note('errors in', JSON.stringify(o), JSON.stringify([...new Set(bad)].slice(0, 10)))
  await c.close()
}
const api = (m, p, data) => ctx.request.fetch(`${url}${p}`, { method: m, data, headers: { Origin: url }, timeout: 200000 })
// For the poster: the dialog, as the video shows it
await still({}, async (p, s) => {
  await p.goto(url); await p.waitForSelector('[data-rows] tr[data-name]'); await p.click('[data-new]'); await p.waitForTimeout(800); await s('dialog-empty')
  await p.fill('[data-new-form] input[name=name]', 'shop'); await p.selectOption('[data-templates]', 'starter'); await p.waitForTimeout(300); await s('dialog')
  await p.evaluate(() => document.querySelectorAll('[data-new-form] details').forEach(d => { d.open = true })); await p.waitForTimeout(300); await s('dialog-advanced')
})
await still({ viewport: { width: 1280, height: 520 } }, async (p, s) => {
  await p.goto(`${url}/?open=p9m-shop`); await p.waitForSelector('[data-panel] td .ok'); await p.waitForTimeout(6000); await s('details')
})
for (const n of ['blog', 'api']) note(n, (await api('POST', '/sandboxes', { name: n, template: 'starter' })).status())
await new Promise(r => setTimeout(r, 15000))
note('stop', (await api('POST', '/sandboxes/p9m-blog/stop')).status())
await new Promise(r => setTimeout(r, 15000))
for (const [n, o] of [['list', {}], ['list-light', { colorScheme: 'light' }], ['list-2x', { deviceScaleFactor: 2, viewport: { width: 1280, height: 390 } }]])
  await still(o, async (p, s) => { await p.goto(url); await p.waitForSelector('[data-rows] tr[data-name]'); await p.waitForTimeout(6000); await s(n) })
await still({}, async (p, s) => {
  await p.goto(`${url}/?open=p9m-shop`); await p.waitForSelector('[data-tab]')
  for (const t of await p.$$eval('[data-tab]', b => b.map(x => x.dataset.tab))) { await p.click(`[data-tab="${t}"]`); await p.waitForTimeout(1500); await s(`tab-${t}`, { fullPage: true }) }

  for (const [n, u] of [['overview', '/overview'], ['tokens', '/settings/tokens'], ['keys', '/settings/ssh-keys']]) { await p.goto(url + u); await p.waitForTimeout(3000); await s(n, { fullPage: true }) }
})
await still({ colorScheme: 'light' }, async (p, s) => { await p.goto(`${url}/overview`); await p.waitForTimeout(3000); await s('overview-light', { fullPage: true }); await p.goto(`${url}/?open=p9m-shop`); await p.waitForTimeout(3000); await s('details-light') })
await still({ viewport: { width: 390, height: 844 } }, async (p, s) => {
  for (const [n, u] of [['phone-list', '/'], ['phone-details', '/?open=p9m-shop'], ['phone-overview', '/overview']]) {
    await p.goto(url + u); await p.waitForTimeout(3000); await s(n)
    note(n, JSON.stringify(await p.evaluate(() => { const l = document.querySelector('[data-list]'), d = document.documentElement; if (l) l.scrollLeft = 9999; return { list: [l?.clientWidth, l?.scrollWidth, l?.scrollLeft], page: [d.clientWidth, d.scrollWidth], buttons: [...document.querySelectorAll('.head-actions button')].map(b => Math.round(b.getBoundingClientRect().top)) } })))
    if (n === 'phone-list') await s('phone-list-scrolled')
  }
})
await still({ admin: true }, async (p, s) => {
  const links = [...new Set(await p.$$eval('nav a[href^="/"]', a => a.map(x => x.getAttribute('href'))))]
  note('links', links.join(' '))
  for (const l of links) { await p.goto(url + l); await p.waitForTimeout(3000); await s(`admin${l.replace(/\W+/g, '-')}`, { fullPage: true }) }
})
await browser.close()
