// The admin's Audit log page in a real browser: it opens with rows (this sign-in's login.admin among them), no script
// error, the chain is whole, and both exports download: JSON lines of events, and a CSV with its header and as many
// records. Run by tests/browser.sh (P9M_UI, P9M_PASSWORD; TARGET_IP: where *.lvh.me goes), after new-sandbox.mjs: the
// loop there stops at the first failure, and this one must not hide that check.
import fs from 'node:fs'
import { chromium } from 'playwright'

const url = process.env.P9M_UI ?? 'http://p9m.lvh.me'
const fail = msg => { console.log(`FAIL: ${msg}`); process.exit(1) }
const pass = msg => console.log(`PASS: ${msg}`)

const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP ?? '127.0.0.1'}`] })
const page = await browser.newPage({ ignoreHTTPSErrors: true, acceptDownloads: true })
const errors = []
page.on('pageerror', e => errors.push(e.message))

await page.goto(`${url}/login`)
await page.fill('input[name=username]', 'admin')
await page.fill('input[name=password]', process.env.P9M_PASSWORD ?? '')
await page.click('button.primary.wide')
await page.waitForSelector('[data-new]')

await page.goto(`${url}/settings/audit`)
// The sign-in above is recorded just after its answer: the page may have been read before it is there
let actions = []
for (let i = 0; i < 10 && !actions.includes('login.admin'); i++) {
  if (i) { await page.waitForTimeout(1000); await page.reload() }
  await page.waitForSelector('[data-audit-rows] tr.audit-row', { timeout: 30000 })
    .catch(async () => fail(`no row on the page: [${(await page.locator('[data-audit-rows]').innerText().catch(() => '')).slice(0, 200)}]`))
  actions = await page.locator('[data-audit-rows] tr.audit-row td.audit-action').allInnerTexts()
}
if (!actions.includes('login.admin')) fail(`no login.admin row: ${actions.slice(0, 20).join(', ')}`)
pass(`the Audit log page shows ${actions.length} rows, this sign-in among them`)

await page.waitForFunction(() => !/checking/.test(document.querySelector('[data-audit-chain]')?.textContent ?? 'checking'), null, { timeout: 60000 })
  .catch(() => fail('the chain check did not finish within a minute'))
const chain = await page.locator('[data-audit-chain]').innerText()
if (!/chain whole/.test(chain)) fail(`the chain: [${chain}]`)
pass(`the page says: ${chain}`)

// download <format>: the file the page's export link gives
async function download(format) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click(`[data-audit-export=${format}]`)])
  const file = await dl.path()
  if (!file) fail(`the ${format} export did not download: ${await dl.failure()}`)
  return { name: dl.suggestedFilename(), text: fs.readFileSync(file, 'utf8') }
}
const jsonl = await download('jsonl')
const events = jsonl.text.split('\n').filter(Boolean).map((l, n) => { try { return JSON.parse(l) } catch { fail(`line ${n + 1} of ${jsonl.name} is not JSON`) } })
if (!events.length || events.some(e => typeof e.seq !== 'number' || typeof e.hash !== 'string')) fail(`${jsonl.name}: not events`)
if (!events.some(e => e.action === 'login.admin')) fail(`${jsonl.name}: no login.admin`)
pass(`the JSONL export downloads: ${jsonl.name}, ${events.length} events`)
const csv = await download('csv')
const records = csv.text.split('\r\n').filter(Boolean)
if (!records[0]?.startsWith('seq,at,action,outcome,')) fail(`${csv.name}: no header: [${records[0]?.slice(0, 100)}]`)
// Each download is recorded and so may add a line to the next: the CSV came after the JSONL, never with fewer
if (records.length - 1 < events.length) fail(`${csv.name}: ${records.length - 1} records, the JSONL had ${events.length}`)
pass(`the CSV export downloads: ${csv.name}, a header and ${records.length - 1} records`)

if (errors.length) fail(`script errors: ${errors.join('; ')}`)
await browser.close()
