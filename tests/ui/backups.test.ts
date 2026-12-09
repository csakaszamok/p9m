import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import vm from 'vm'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'backups.js'), 'utf8')
const NOW = new Date(2026, 11, 9, 12, 0).getTime()

interface Fake { textContent?: string; value?: string; dateTime?: string }
type Answer = { html: string | null; busy?: boolean; ok?: boolean }

/** ui/backups.js on a fake page */
function run({ html = 'A', busy = false, zone = 'Europe/Budapest' as string | null, times = [] as string[] } = {}) {
  const tz: Fake = { value: 'UTC' }, shownZone: Fake = { textContent: 'UTC' }
  const els = times.map(dateTime => ({ dateTime, textContent: 'UTC time' }))
  const find = (s: string) => s === '[data-tz]' ? [tz] : s === '[data-zone]' ? [shownZone] : s === 'time' ? els : []
  const page = { open: false, hidden: false }
  const boxes = { innerHTML: html, hasAttribute: () => busy, querySelector: () => page.open ? {} : null, querySelectorAll: find }
  let answer: Answer = { html, busy }
  const fetch = vi.fn(async () => ({ ok: answer.ok !== false, text: async () => '' }))
  const location = { reload: vi.fn() }
  let next: (() => Promise<void>) | null = null
  class FakeDate extends Date { constructor(...a: unknown[]) { super(...(a.length ? a : [NOW]) as [number]) } }
  class DOMParser { parseFromString() { return { querySelector: () => answer.html === null ? null : { innerHTML: answer.html, hasAttribute: () => answer.busy === true } } } }
  vm.runInNewContext(source, {
    document: { querySelector: () => boxes, querySelectorAll: find, get hidden() { return page.hidden } },
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: zone }) }) },
    Date: FakeDate, DOMParser, fetch, location, setTimeout: (f: () => Promise<void>) => { next = f },
  })
  /** The next look at it, with this answer; whether there is one after that */
  const look = async (a: Answer) => {
    answer = a
    const f = next!
    next = null
    await f()
    return next !== null
  }
  return { tz, shownZone, els, boxes, page, fetch, location, look, looks: () => next !== null }
}

describe('ui/backups.js', () => {
  it("the forms send the browser's time zone, and the page names it", () => {
    const { tz, shownZone } = run()
    expect([tz.value, shownZone.textContent]).toEqual(['Europe/Budapest', 'Europe/Budapest'])
  })
  it('no zone known: UTC, as without JavaScript', () => {
    const { tz, shownZone, els } = run({ zone: null, times: ['2026-12-09T03:04:00.000Z'] })
    expect([tz.value, shownZone.textContent, els[0].textContent]).toEqual(['UTC', 'UTC', 'UTC time'])
  })
  it('times as the browser has them', () => {
    const at = (...a: [number, number, number, number, number]) => new Date(...a).toISOString()
    const { els } = run({ times: [at(2026, 11, 9, 3, 4), at(2026, 11, 8, 23, 59), at(2026, 11, 7, 3, 4), at(2027, 0, 4, 10, 0)] })
    expect(els.map(e => e.textContent)).toEqual(['today 03:04', 'yesterday 23:59', '7 Dec 03:04', '4 Jan 2027 10:00'])
  })
  it('nothing is being done: the page stays as it is', () => expect(run().looks()).toBe(false))
  it('while something is: the page again, until it is over', async () => {
    const { look, boxes, fetch } = run({ busy: true })
    expect(await look({ html: 'A', busy: true })).toBe(true)
    expect(await look({ html: 'B', busy: true })).toBe(true)
    expect(boxes.innerHTML).toBe('B')
    expect(await look({ html: 'C' })).toBe(false)
    expect(boxes.innerHTML).toBe('C')
    expect(fetch).toHaveBeenCalledTimes(3)
  })
  it('an open form, or a page in the background, is left alone', async () => {
    const { look, boxes, page, fetch } = run({ busy: true })
    page.open = true
    expect(await look({ html: 'B' })).toBe(true)
    Object.assign(page, { open: false, hidden: true })
    expect(await look({ html: 'B' })).toBe(true)
    expect([boxes.innerHTML, fetch.mock.calls.length]).toEqual(['A', 0])
    page.hidden = false
    expect(await look({ html: 'B' })).toBe(false)
    expect(boxes.innerHTML).toBe('B')
  })
  it('Purgatorium away for a moment: later again; signed out: to the sign-in', async () => {
    const { look, location, fetch, boxes } = run({ busy: true })
    expect(await look({ html: null, ok: false })).toBe(true)
    fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await look({ html: 'B' })).toBe(true)
    expect(boxes.innerHTML).toBe('A')
    expect(location.reload).not.toHaveBeenCalled()
    expect(await look({ html: null })).toBe(false)
    expect(location.reload).toHaveBeenCalled()
  })
})
