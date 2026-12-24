import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { SANDBOX_VIEW_BODY } from '../../services/ui/layout'

// Browsers read an input's pattern with the v flag, and leave the field unchecked when it is not valid there
const files = ['ui', 'services', 'routes'].flatMap(dir => (fs.readdirSync(dir, { recursive: true }) as string[]).map(f => path.join(dir, f)))
  .filter(f => /\.(ts|js|html)$/.test(f) && !/swagger-ui|xterm/.test(f))
// In the sources they stand in template literals: \\- is \- on the page
const patterns = files.flatMap(f => [...fs.readFileSync(f, 'utf8').matchAll(/<input\b[^>]*?\spattern="([^"]+)"/g)].map(m => ({ f, p: m[1].replaceAll('\\\\', '\\') })))
const whole = (p: string) => new RegExp(`^(?:${p})$`, 'v')

describe("every input's pattern", () => {
  it('is found, and each compiles as the browser does it', () => {
    expect(patterns.length).toBeGreaterThanOrEqual(7)
    for (const { f, p } of patterns) expect(() => new RegExp(p, 'v'), `${f}: ${p}`).not.toThrow()
  })
  it('takes a good value and refuses a bad one', () => {
    for (const { f, p } of patterns) {
      const [good, bad] = p.startsWith('[a-z0-9]') ? [['shop', 'my-shop_2', '7'], ['Shop', '-shop', 'my shop', 'a'.repeat(64)]] : [['30m', '7d', '0', 'off'], ['30', 'm', '-1h', 'soon']]
      for (const v of good) expect(whole(p).test(v), `${f}: ${v}`).toBe(true)
      for (const v of bad) expect(whole(p).test(v), `${f}: ${v}`).toBe(false)
    }
  })
  it("the New dialog's name, as it is on the page", () => {
    const p = /<input name="name"[^>]*pattern="([^"]+)"/.exec(SANDBOX_VIEW_BODY)![1]
    expect(whole(p).test('my-shop')).toBe(true)
    expect(whole(p).test('My shop')).toBe(false)
  })
})
