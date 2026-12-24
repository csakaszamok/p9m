// Outgoing traffic in a real browser: the admin's Settings → Outgoing traffic opens with its lists and no script error,
// and a sandbox's Outgoing tab (the one new-sandbox.mjs made, which runs before this file) shows its rules or says why it
// is not filtered; + Add opens the Allow dialog with its port field. Run by tests/browser.sh (P9M_UI, P9M_PASSWORD;
// TARGET_IP: where *.lvh.me goes).
import { chromium } from 'playwright'

const url = process.env.P9M_UI ?? 'http://p9m.lvh.me'
const fail = msg => { console.log(`FAIL: ${msg}`); process.exit(1) }
const pass = msg => console.log(`PASS: ${msg}`)

const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP ?? '127.0.0.1'}`] })
const page = await browser.newPage({ ignoreHTTPSErrors: true })
const errors = []
page.on('pageerror', e => errors.push(e.message))

await page.goto(`${url}/login`)
await page.fill('input[name=username]', 'admin')
await page.fill('input[name=password]', process.env.P9M_PASSWORD ?? '')
await page.click('button.primary.wide')
await page.waitForSelector('[data-new]')

await page.goto(`${url}/settings/egress`)
await page.waitForSelector('[data-egress-settings-form]', { timeout: 30000 })
  .catch(async () => fail(`no settings form: [${(await page.locator('[data-egress-settings]').innerText().catch(() => '')).slice(0, 200)}]`))
const base = await page.inputValue('[data-egress-settings-form] textarea[name=base]')
if (!base.split(/\s+/).some(entry => entry === 'registry.npmjs.org')) fail(`the base list: [${base.slice(0, 200)}]`)
const waiting = await page.locator('[data-egress-waiting] h2').innerText()
if (!/^Waiting for an admin \(\d+\)$/.test(waiting)) fail(`the waiting list's head: [${waiting}]`)
pass(`Settings → Outgoing traffic: the base list, and "${waiting}"`)
if (errors.length) fail(`script errors on the settings page: ${errors.join('; ')}`)

await page.goto(`${url}/`)
await page.waitForSelector('tr[data-name]', { timeout: 30000 }).catch(() => fail('no sandbox in the list'))
await page.locator('tr[data-name]').first().click()
await page.waitForSelector('[data-tab=egress]', { timeout: 30000 }).catch(() => fail('no Outgoing tab'))
await page.click('[data-tab=egress]')
await page.waitForFunction(() => { const b = document.querySelector('[data-tabpanel=egress] [data-egress]'); return b && !/Loading…/.test(b.textContent) }, null, { timeout: 30000 })
  .catch(() => fail('the Outgoing tab did not load'))
const tab = (await page.locator('[data-tabpanel=egress]').innerText()).replace(/\s+/g, ' ')
if (!/Waiting \(\d+\)|not filtered|everything gets out/.test(tab)) fail(`the Outgoing tab: [${tab.slice(0, 300)}]`)
pass(`the Outgoing tab: [${tab.slice(0, 120)}…]`)

if (await page.locator('[data-tabpanel=egress] [data-egress-act=add]').count()) {
  await page.click('[data-tabpanel=egress] [data-egress-act=add]')
  // The port is picked: 443 (checked first), 80, both, or another one typed
  await page.waitForSelector('[data-egress-dialog][open] [role=radiogroup] input[type=radio][name=port][value="443"]:checked', { timeout: 10000 })
    .catch(() => fail('+ Add did not open the Allow dialog with its port choice (443 picked)'))
  const ports = await page.locator('[data-egress-dialog][open] input[type=radio][name=port]').evaluateAll(l => l.map(i => i.value).join(','))
  if (ports !== '443,80,both,other') fail(`the Allow dialog's ports: ${ports}`)
  await page.keyboard.press('Escape')
  pass('+ Add opens the Allow dialog: port 443, 80, both or another, 443 picked')
}
if (errors.length) fail(`script errors: ${errors.join('; ')}`)
await browser.close()
