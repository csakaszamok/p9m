// The New sandbox dialog in a real browser: Create, then the row and the panel show a ticking stopwatch, no script
// error, the sandbox runs, and its Details say how long the create took; Back gives the list again. Run by tests/browser.sh (P9M_UI, P9M_PASSWORD;
// TARGET_IP: where *.lvh.me goes). Prints `created <name>` for the cleanup.
import { chromium } from 'playwright'

const url = process.env.P9M_UI ?? 'http://p9m.lvh.me'
const fail = msg => { console.log(`FAIL: ${msg}`); process.exit(1) }
const pass = msg => console.log(`PASS: ${msg}`)

const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP ?? '127.0.0.1'}`] })
const page = await browser.newPage({ ignoreHTTPSErrors: true })
const errors = []
page.on('pageerror', e => errors.push(e.message))
page.on('requestfailed', r => { if (r.url().endsWith('/sandboxes') && r.method() === 'POST') errors.push(`POST /sandboxes: ${r.failure()?.errorText}`) })

await page.goto(`${url}/login`)
await page.fill('input[name=username]', 'admin')
await page.fill('input[name=password]', process.env.P9M_PASSWORD ?? '')
await page.click('button.primary.wide')
await page.waitForSelector('[data-new]')
await page.click('[data-new]')
await page.waitForFunction(() => document.querySelector('[data-runtimes] option') && document.querySelector('[data-templates] option'))
// No name is asked for: Purgatorium gives one. This one gets a stack, so that its create can be watched
if (await page.locator('[data-new-form] [name=name]').count()) fail('the New dialog has a name field')
pass('the New dialog asks for no name')
await page.selectOption('[data-templates]', 'claude-code')
const isCreate = r => r.url().endsWith('/sandboxes') && r.request().method() === 'POST'
// Printed as soon as the answer has it, for the cleanup
const created = page.waitForResponse(isCreate, { timeout: 300000 }).then(async r => {
  if ('name' in r.request().postDataJSON()) fail('a name was sent')
  if (r.status() !== 201) fail(`the create: ${r.status()}`)
  const made = (await r.json()).name.replace(/^[^-]+-/, '')
  console.log(`created ${made}`)
  return made
})
await page.click('[data-new-form] button[value=create]')
// At once, before the list can have it under its name: its row and its page have none yet
const unnamed = (await page.locator('tr[data-name$="-(new)"]').innerText({ timeout: 2000 }).catch(() => '')).replace(/\s+/g, ' ')
if (!/creating… \d+:\d\d/.test(unnamed)) fail(`no unnamed row with a stopwatch: [${unnamed}]`)

const panel = async () => (await page.locator('[data-panel]').innerText().catch(() => '')).replace(/\s+/g, ' ')
const secs = text => { const m = /(\d+):(\d\d)/.exec(text); return m ? Number(m[1]) * 60 + Number(m[2]) : null }
await page.waitForTimeout(500)
const first = { panel: await panel() }
await page.waitForTimeout(2500)
const later = { panel: await panel() }
if (errors.length) fail(`script errors while creating: ${errors.join('; ')}`)
if (!/Creating… \d+:\d\d/.test(first.panel)) fail(`no stopwatch in its panel: [${first.panel}]`)
// Finished meanwhile (a fast server): nothing more to see ticking
if (/Creating…/.test(later.panel) && !(secs(later.panel) > secs(first.panel))) fail(`its stopwatch does not tick: [${first.panel}] → [${later.panel}]`)
pass(`a stopwatch in its row and its panel: [${unnamed}], [${first.panel}] → [${later.panel}]`)
const name = await created

await page.waitForFunction(n => [...document.querySelectorAll('tr[data-name]')].some(r => r.dataset.name.endsWith(`-${n}`) && /running/.test(r.innerText)), name, { timeout: 300000 })
if (errors.length) fail(`script errors: ${errors.join('; ')}`)
pass('it runs')
await page.waitForSelector('[data-tab=settings]', { timeout: 30000 }).catch(async () => fail(`its panel did not open: [${await panel()}]`))
await page.click('[data-tab=settings]')
const details = (await page.locator('[data-tabpanel=settings]').innerText()).replace(/\s+/g, ' ')
const took = /Created in (\d+ s|\d+ min( \d+ s)?)/.exec(details)
took ? pass(`its Details: Created in ${took[1]}`) : fail(`no Created in in its Details: [${details.slice(0, 200)}]`)
// Its page has an address of its own; Back at the top gives the list, with the focus on its row
if (!new URL(page.url()).searchParams.get('open')?.endsWith(`-${name}`)) fail(`its page's address: ${page.url()}`)
// Unsaved text: Esc, and Enter in the search, ask, and the key that asked does not answer
const asked = async (what, press) => {
  await page.fill('[data-app-names-form] input[name=names]', 'typed')
  await press()
  await page.waitForTimeout(300)
  if (!await page.locator('[data-confirm-dialog][open]').count()) fail(`${what} with unsaved text: no question stays open (${page.url()})`)
  // Answered once its close event is out, which a busy browser sends late
  await page.evaluate(() => new Promise(done => {
    const dlg = document.querySelector('[data-confirm-dialog]')
    dlg.addEventListener('close', done, { once: true })
    dlg.querySelector('[value=cancel]').click()
  }))
  if (await page.locator('[data-details]').isHidden()) fail(`${what}, then Cancel: the page is gone`)
  pass(`${what} with unsaved text asks; Cancel stays`)
}
await asked('Esc', async () => { await page.focus('[data-tab=settings]'); await page.keyboard.press('Escape') })
await asked('Enter in the search', async () => { await page.focus('[data-filter-text]'); await page.keyboard.press('Enter') })
await page.fill('[data-app-names-form] input[name=names]', '')
await page.focus('[data-tab=settings]')
await page.click('[data-details-back]')
await page.waitForFunction(n => !location.search && !document.querySelector('[data-list]').hidden && document.activeElement?.dataset.open?.endsWith(`-${n}`), name, { timeout: 10000 })
  .catch(() => fail(`Back did not give the list: ${page.url()}`))
if (errors.length) fail(`script errors: ${errors.join('; ')}`)
pass('Back gives the list again')
// Its page left open while it is made: it turns into the page of the name the answer gives
await page.click('[data-new]')
const answered = page.waitForResponse(isCreate, { timeout: 300000 })
await page.click('[data-new-form] button[value=create]')
const answer = await answered
if (answer.status() !== 201) fail(`a second create: ${answer.status()}`)
const picked = (await answer.json()).name
console.log(`created ${picked.replace(/^[^-]+-/, '')}`)
await page.waitForFunction(n => new URLSearchParams(location.search).get('open') === n && !document.querySelector('tr[data-name$=")"]'), picked, { timeout: 30000 })
  .catch(async () => fail(`the page of ${picked} did not open: ${page.url()} [${await panel()}]`))
await page.waitForSelector('[data-tab=settings]', { timeout: 30000 }).catch(async () => fail(`the panel of ${picked} did not open: [${await panel()}]`))
if (errors.length) fail(`script errors: ${errors.join('; ')}`)
pass(`${picked} was made, and its page opened`)
await browser.close()
