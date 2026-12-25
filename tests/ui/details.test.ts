import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const D = require('../../ui/details.js')
const P = require('../../ui/panel.js')

describe('the address of a sandbox’s details', () => {
  it('is the list’s with ?open=, and is read back', () => {
    expect(D.address('/', 'p9m-shop')).toBe('/?open=p9m-shop')
    expect(D.address('/admin', 'p9m-shop')).toBe('/admin?open=p9m-shop')
    expect(D.address('/admin', null)).toBe('/admin')
    expect(D.nameIn(D.address('/', 'a&b=c #d').slice(1))).toBe('a&b=c #d')
    expect(D.nameIn('?q=shop')).toBeNull()
    expect(D.nameIn('?open=')).toBeNull()
  })
})

/** A window with a session history: entries, back() (which tells of it later, as a browser does), a scroll position. */
function browser(url = '/', state: unknown = null) {
  const entries = [{ url, state }]
  let at = 0
  const heard: (() => unknown)[] = []
  const go = async (by: number) => { at += by; for (const f of heard) await f() }
  const win = {
    scrollY: 0,
    scrollTo(_x: number, y: number) { win.scrollY = y },
    addEventListener(_type: string, f: () => unknown) { heard.push(f) },
    location: {
      get pathname() { return entries[at].url.split('?')[0] },
      get search() { const q = entries[at].url.split('?')[1]; return q ? `?${q}` : '' },
    },
    history: {
      scrollRestoration: 'auto',
      get state() { return entries[at].state },
      pushState(state: unknown, _t: string, url: string) { entries.splice(++at, Infinity, { url, state }) },
      replaceState(state: unknown, _t: string, url: string) { entries[at] = { url, state } },
      back: vi.fn(() => { setTimeout(() => go(-1)) }),
    },
  }
  return { win, go, urls: () => entries.map(e => e.url), url: () => entries[at].url }
}
function setup(url?: string, state?: unknown) {
  const b = browser(url, state)
  const log: string[] = []
  const mayLeave = vi.fn(async () => true)
  const page = D.pages({ win: b.win, show: (n: string) => { log.push(`show ${n}`) }, hide: (n: string) => { log.push(`hide ${n}`) }, mayLeave })
  page.start()
  return { ...b, log, mayLeave, page }
}
const settled = () => new Promise(r => setTimeout(r))

describe('details as a page', () => {
  it('opening adds one entry to the history, at the top of the page; Back gives the list as it was scrolled', async () => {
    const t = setup('/?q=shop')
    t.win.scrollY = 640
    await t.page.open('p9m-a')
    expect(t.urls()).toEqual(['/?q=shop', '/?open=p9m-a'])
    expect(t.win.scrollY).toBe(0)
    expect(t.page.shown()).toBe('p9m-a')
    await t.page.leave()
    await settled()
    expect(t.url()).toBe('/?q=shop')
    expect(t.win.scrollY).toBe(640)
    expect(t.log).toEqual(['show p9m-a', 'hide p9m-a'])
    expect(t.page.shown()).toBeNull()
  })
  it("the browser's Back and Forward do the same", async () => {
    const t = setup()
    t.win.scrollY = 300
    await t.page.open('p9m-a')
    await t.go(-1)
    expect(t.win.scrollY).toBe(300)
    await t.go(1)
    expect(t.log).toEqual(['show p9m-a', 'hide p9m-a', 'show p9m-a'])
    expect(t.page.shown()).toBe('p9m-a')
  })
  it('from one sandbox to another: still one step back to the list', async () => {
    const t = setup()
    await t.page.open('p9m-a')
    await t.page.open('p9m-b')
    expect(t.urls()).toEqual(['/', '/?open=p9m-b'])
    expect(t.page.shown()).toBe('p9m-b')
  })
  it('another one opened at once after leaving, while the way back is still under way', async () => {
    const t = setup()
    await t.page.open('p9m-a')
    await t.page.leave()
    expect(await t.page.open('p9m-b')).toBe(true)
    await settled()
    expect(t.page.shown()).toBe('p9m-b')
    expect(t.urls()).toEqual(['/', '/?open=p9m-b'])
    expect(t.log).toEqual(['show p9m-a', 'hide p9m-a', 'show p9m-b'])
  })
  it('left while it loaded: open says it is not shown', async () => {
    const b = browser()
    let loaded = () => {}
    const page = D.pages({ win: b.win, show: () => new Promise<void>(r => { loaded = r }), hide: () => {}, mayLeave: async () => true })
    page.start()
    const opening = page.open('p9m-a')
    await page.leave()
    loaded()
    expect(await opening).toBe(false)
  })
  it('a reload during a create, at its unnamed address: the list, not a page that is not there', () => {
    const { log, win } = setup('/?open=p9m-%28new%29')
    expect(log).toEqual([])
    expect(win.location.search).toBe('')
  })
  it('Back from the unnamed page, then Forward after the create ended: the list again', async () => {
    const t = setup()
    await t.page.open('p9m-(new)')
    await t.go(-1)
    await t.go(1)
    expect(t.log).toEqual(['show p9m-(new)', 'hide p9m-(new)'])
    expect([t.page.shown(), t.win.location.search]).toEqual([null, ''])
  })
  it('opened by a link or a reload: shown at once; Back stays on p9m, with the list', async () => {
    const t = setup('/admin?open=p9m-a')
    expect(t.log).toEqual(['show p9m-a'])
    await t.page.leave()
    expect(t.win.history.back).not.toHaveBeenCalled()
    expect(t.urls()).toEqual(['/admin'])
  })
  it('opening the one shown again does nothing', async () => {
    const t = setup()
    await t.page.open('p9m-a')
    await t.page.open('p9m-a')
    expect(t.log).toEqual(['show p9m-a'])
    expect(t.urls()).toHaveLength(2)
  })
  it('something typed and not to be lost: stays, also at its address after the browser’s Back', async () => {
    const t = setup()
    await t.page.open('p9m-a')
    t.mayLeave.mockResolvedValue(false)
    expect(await t.page.leave()).toBe(false)
    expect(await t.page.open('p9m-b')).toBe(false)
    await t.go(-1)
    expect(t.url()).toBe('/?open=p9m-a')
    expect(t.page.shown()).toBe('p9m-a')
    expect(t.log).toEqual(['show p9m-a'])
    // A sandbox whose creation failed has nothing to ask about
    await t.page.leave(true)
    expect(t.page.shown()).toBeNull()
  })
  it('Back pressed again while the question is open asks once', async () => {
    const t = setup('/overview')
    await t.page.open('p9m-a')
    let answer = (_: boolean) => {}
    t.mayLeave.mockImplementation(() => new Promise<boolean>(r => { answer = r }))
    const leaving = t.page.leave()
    await t.go(-1)
    expect(t.mayLeave).toHaveBeenCalledTimes(1)
    answer(true)
    await leaving
    expect(t.page.shown()).toBeNull()
    expect(t.url()).toBe('/overview')
  })
})

describe('something typed in the details', () => {
  const field = (value: string, defaultValue = '', type = 'text', kept = false) => ({ value, defaultValue, type, closest: (s: string) => kept && s === '[data-ports-form]' ? {} : null })
  it('a field that no longer holds what it was shown with', () => {
    expect(P.hasTyped([])).toBe(false)
    expect(P.hasTyped([field('8080', '8080'), field('')])).toBe(false)
    expect(P.hasTyped([field('8080', '8080'), field('/srv/da')])).toBe(true)
    expect(P.hasTyped([field('', '8080')])).toBe(true)
  })
  it('not a checkbox, a picked file or a hidden field', () => {
    for (const type of ['checkbox', 'radio', 'file', 'hidden']) expect(P.hasTyped([field('x', '', type)])).toBe(false)
  })
  it('not the Ports editor: what is typed there is kept as a draft', () => {
    expect(P.hasTyped([field('81', '80', 'number', true)])).toBe(false)
  })
})
