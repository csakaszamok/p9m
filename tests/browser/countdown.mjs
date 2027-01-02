// The time left until the sign-out, in a real browser: in view on every page without opening anything, on a wide screen
// and on a phone's, and the top bar stays within the screen. Run by tests/browser.sh, as new-sandbox.mjs
import { chromium } from 'playwright'

const url = process.env.P9M_UI ?? 'http://p9m.lvh.me'
const browser = await chromium.launch({ args: ['--no-proxy-server', `--host-resolver-rules=MAP *.lvh.me ${process.env.TARGET_IP ?? '127.0.0.1'}`] })
const page = await browser.newPage({ ignoreHTTPSErrors: true })
await page.goto(`${url}/login`)
await page.fill('input[name=username]', 'admin')
await page.fill('input[name=password]', process.env.P9M_PASSWORD ?? '')
await page.click('button.primary.wide')
await page.waitForSelector('[data-new]')
let failed = false
for (const width of [1280, 800, 360]) {
  await page.setViewportSize({ width, height: 700 })
  for (const at of ['/', '/overview', '/archived', '/settings/tokens']) {
    await page.goto(url + at)
    await page.waitForFunction(() => document.querySelector('[data-idle-left]')?.textContent, null, { timeout: 10000 }).catch(() => {})
    const seen = await page.evaluate(() => {
      const e = document.querySelector('[data-idle-left]'), r = e?.getBoundingClientRect()
      if (!r) return { text: 'not in the page' }
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return { text: e.textContent, ok: /^\d+ (min|s)$/.test(e.textContent) && e.checkVisibility() && r.x >= 0 && r.right <= innerWidth && e.contains(top), wide: document.querySelector('.appbar').scrollWidth > innerWidth }
    })
    if (!seen.ok || seen.wide) { failed = true; console.log(`FAIL: the sign-out countdown at ${at}, ${width} px: ${JSON.stringify(seen)}`) }
  }
}
await browser.close()
if (failed) process.exit(1)
console.log('PASS: the sign-out countdown is in view on every page, on a phone too')
