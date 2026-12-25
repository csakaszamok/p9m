import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createRequire } from 'module'
const M = createRequire(import.meta.url)('../../ui/more.js')
const P = createRequire(import.meta.url)('../../ui/panel.js')
const E = createRequire(import.meta.url)('../../ui/egress.js')

const none = (n: number) => Array<boolean>(n).fill(false)
const count = (a: boolean[]) => a.filter(Boolean).length

describe('which rows are shown', () => {
  it('20 or fewer, or only a few over (5): all of them, no button', () => {
    for (const n of [0, 1, 20, 21, 25]) expect(M.pick(none(n))).toMatchObject({ hidden: 0, shown: none(n).map(() => true) })
  })
  it('more: the first 20, the rest counted; a click shows 20 more', () => {
    const one = M.pick(none(77))
    expect([count(one.shown), one.shown.indexOf(false), one.hidden, one.next, one.upTo]).toEqual([20, 20, 57, 20, 40])
    const two = M.pick(none(77), one.upTo)
    expect([count(two.shown), two.hidden, two.next, two.upTo]).toEqual([40, 37, 20, 60])
    // the last click: 17 are left, all of them
    const three = M.pick(none(77), two.upTo)
    expect([three.hidden, three.next]).toEqual([17, 17])
    expect(M.pick(none(77), three.upTo).hidden).toBe(0)
    // 22 would leave 2 behind: the click shows them too
    expect(M.pick(none(42)).next).toBe(22)
  })
  it('a row that must be seen is shown wherever it is, and is not counted as hidden', () => {
    const keep = none(77)
    keep[50] = keep[76] = true
    const p = M.pick(keep)
    expect([p.shown[50], p.shown[76], p.shown[49], p.hidden, count(p.shown)]).toEqual([true, true, false, 55, 22])
    // the kept ones leave only 5 behind: all shown
    expect(M.pick(none(30).map((_, i) => i >= 25)).hidden).toBe(0)
  })
  it('a click always shows something, also when the next 20 are shown already', () => {
    const p = M.pick(none(77).map((_, i) => i >= 20 && i < 40))
    expect([p.hidden, p.next, p.upTo]).toEqual([37, 20, 60])
  })
  it('the button says what it shows more of', () => {
    // it begins with what the button reads
    expect(M.label('sandboxes', M.pick(none(77)))).toBe('More (57): show 20 more sandboxes')
  })
  it('one is said in the singular', () => {
    for (const [what, one] of [['sandboxes', 'sandbox'], ['waiting addresses', 'waiting address'], ['saved entries', 'saved entry'], ['backups', 'backup'], ['names', 'name']]) {
      expect(M.label(what, { hidden: 30, next: 1 })).toBe(`More (30): show 1 more ${one}`)
    }
  })
})

describe('a page made on the server: the rest in a <details>', () => {
  it('a short list stays whole', () => {
    expect(M.details(['<li>a</li>'], 'entries', (r: string) => `<ul>${r}</ul>`)).toBe('<ul><li>a</li></ul>')
  })
  it('a long one: 20, then the rest behind More; what must be seen stays outside', () => {
    const items = Array.from({ length: 30 }, (_, i) => `<li>${i}.</li>`)
    const html = M.details(items, 'entries', (r: string) => `<ul>${r}</ul>`, (_: string, i: number) => i === 29)
    const [shown, rest] = html.split('<details class="more-rest">')
    expect(shown.match(/<li>/g)).toHaveLength(21)
    expect(shown).toContain('<li>29.</li>')
    expect(rest).toContain('<summary><span class="when-closed">More (9)<span class="sr-only">: show 9 more entries</span></span><span class="when-open">Less<span class="sr-only">: hide 9 entries</span></span></summary><ul><li>20.</li>')
    expect(html).not.toContain('<script')
  })
})

// ---------- the page's part, on a small stand-in for the DOM ----------

class El {
  children: El[] = []
  parentElement: El | null = null
  attrs: Record<string, string> = {}
  hidden = false
  textContent = ''
  className = ''
  type = ''
  constructor(public tagName: string, public doc: Doc) {}
  get dataset() {
    const d: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.attrs)) if (k.startsWith('data-')) d[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v
    return d
  }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  hasAttribute(k: string) { return k in this.attrs }
  get classList() { return { contains: (c: string) => this.className.split(' ').includes(c) } }
  append(...kids: El[]) { for (const k of kids) { k.parentElement = this; this.children.push(k) } return this }
  after(k: El) { const p = this.parentElement!; k.parentElement = p; p.children.splice(p.children.indexOf(this) + 1, 0, k) }
  remove() { const p = this.parentElement!; p.children.splice(p.children.indexOf(this), 1); this.parentElement = null; if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body }
  get nextElementSibling(): El | null { const p = this.parentElement; return p ? p.children[p.children.indexOf(this) + 1] ?? null : null }
  all(): El[] { return this.children.flatMap(c => [c, ...c.all()]) }
  contains(x: El | null) { return x === this || this.all().includes(x!) }
  closest(sel: string): El | null { return this.tagName === sel.toUpperCase() ? this : this.parentElement?.closest(sel) ?? null }
  querySelector(sel: string): El | null {
    if (sel === 'a[data-open]') return this.all().find(e => e.tagName === 'A' && e.hasAttribute('data-open')) ?? null
    if (sel === 'details[open]') return this.all().find(e => e.tagName === 'DETAILS' && e.hasAttribute('open')) ?? null
    return this.all().find(e => e.tagName === 'A' || e.tagName === 'BUTTON') ?? null
  }
  querySelectorAll(sel: string) {
    const key = sel === '[data-more]' ? 'data-more' : 'data-more-btn'
    return this.all().filter(e => e.hasAttribute(key))
  }
  focus() { this.doc.activeElement = this }
}
class Doc {
  body: El
  activeElement: El
  constructor() { this.body = new El('BODY', this); this.activeElement = this.body }
  createElement(tag: string) { return new El(tag.toUpperCase(), this) }
  querySelectorAll(sel: string) { return this.body.querySelectorAll(sel) }
}

/** A table of n rows, each with a link, on a page */
function page(n: number, key = 'k', keep: number[] = []) {
  const doc = new Doc()
  const tbody = doc.createElement('tbody'), table = doc.createElement('table'), box = doc.createElement('div')
  doc.body.append(box.append(table.append(tbody)))
  const fill = (m: number, kept = keep) => {
    tbody.children = []
    if (!tbody.contains(doc.activeElement)) doc.activeElement = doc.activeElement.parentElement ? doc.activeElement : doc.body
    for (let i = 0; i < m; i++) {
      const tr = doc.createElement('tr')
      if (kept.includes(i)) tr.setAttribute('data-keep', '')
      tbody.append(tr.append(doc.createElement('a')))
    }
  }
  tbody.setAttribute('data-more', key)
  tbody.setAttribute('data-more-what', 'sandboxes')
  fill(n)
  return { doc, tbody, table, box, fill, shown: () => tbody.children.filter(r => !r.hidden).length, button: () => box.children.find(c => c.tagName === 'BUTTON') }
}

describe('More on the page', () => {
  beforeEach(() => M.forget(() => true))
  it('hides the rows over 20 and puts a real button after the table', () => {
    const p = page(77)
    M.apply(p.doc)
    expect(p.shown()).toBe(20)
    const b = p.button()!
    expect([b.tagName, b.type, b.textContent, b.getAttribute('aria-label'), p.table.nextElementSibling === b]).toEqual(['BUTTON', 'button', 'More (57)', 'More (57): show 20 more sandboxes', true])
    M.apply(p.doc)
    expect(p.box.children).toHaveLength(2)
  })
  it('a click shows 20 more; after a refresh the same rows stay shown and the button keeps the focus', () => {
    const p = page(77)
    M.apply(p.doc)
    p.button()!.focus()
    M.more(p.doc, 'k')
    expect([p.shown(), p.button()!.textContent, p.doc.activeElement === p.button()]).toEqual([40, 'More (37)', true])
    M.draw(p.doc, () => p.fill(78))
    expect([p.shown(), p.button()!.textContent]).toEqual([40, 'More (38)'])
  })
  it('the last click takes the button away and puts the focus on the first row it showed, never on what acts', () => {
    const p = page(42)
    M.apply(p.doc)
    p.button()!.focus()
    M.more(p.doc, 'k')
    const row = p.tbody.children[20]
    // the row's button or link may do something at once: the row itself
    expect([p.shown(), p.button(), p.doc.activeElement === row, row.getAttribute('tabindex')]).toEqual([42, undefined, true, '-1'])
  })
  it("a link that opens the row's page takes the focus", () => {
    const p = page(42)
    const open = p.tbody.children[20].children[0]
    open.setAttribute('data-open', 'x')
    M.apply(p.doc)
    M.more(p.doc, 'k')
    expect(p.doc.activeElement).toBe(open)
  })
  it('a held Enter does no more than open rows: its repeats do nothing on More, nor where More left the focus', () => {
    const p = page(42)
    const open = p.tbody.children[20].children[0]
    open.setAttribute('data-open', 'x')
    M.apply(p.doc)
    const stopped = (target: El, repeat: boolean, key = 'Enter') => { let no = false; M.held({ key, repeat, target, preventDefault: () => { no = true } }); return no }
    expect([stopped(p.button()!, false), stopped(p.button()!, true), stopped(open, true)]).toEqual([false, true, false])
    M.more(p.doc, 'k')
    expect([stopped(open, true), stopped(open, false), stopped(open, true, 'Tab')]).toEqual([true, false, false])
  })
  it('a list that shrinks so that it needs no button: the focus goes to a row, and no later refresh takes it', () => {
    const p = page(77)
    M.apply(p.doc)
    p.button()!.focus()
    M.draw(p.doc, () => p.fill(22))
    expect([p.button(), p.doc.activeElement === p.tbody.children[21]]).toEqual([undefined, true])
    p.doc.activeElement = p.doc.body
    M.draw(p.doc, () => p.fill(77))
    expect(p.doc.activeElement).toBe(p.doc.body)
  })
  it.each([77, 22])('a list that is gone for good: it does not take the focus long after, back with %i rows', n => {
    vi.useFakeTimers()
    try {
      const p = page(77)
      M.apply(p.doc)
      p.button()!.focus()
      M.draw(p.doc, () => { p.fill(0); p.button()!.remove() })
      vi.advanceTimersByTime(10_000)
      M.draw(p.doc, () => p.fill(n))
      expect(p.doc.activeElement).toBe(p.doc.body)
    } finally { vi.useRealTimers() }
  })
  it('newcomers: what was not there when the list was first seen, until the page is left', () => {
    const fresh = (ids: string[]) => [...M.newcomers('panel allowed', ids)]
    expect(fresh(['a', 'b'])).toEqual([])
    expect(fresh(['a', 'b', 'c'])).toEqual(['c'])
    expect(fresh(['a', 'b', 'c'])).toEqual(['c'])
    M.forget((k: string) => k.startsWith('panel '))
    expect(fresh(['a', 'b', 'c'])).toEqual([])
  })
  it('a button that a refresh makes anew gets the focus back, also when its rows come later', () => {
    const p = page(77)
    M.apply(p.doc)
    p.button()!.focus()
    // the box is drawn anew, at first without the list
    M.draw(p.doc, () => { p.fill(0); p.button()!.remove() })
    M.draw(p.doc, () => p.fill(77))
    expect(p.doc.activeElement).toBe(p.button())
  })
  it('keeps a row marked to be seen, one with the focus and one with something open', () => {
    const p = page(77, 'k', [60])
    p.tbody.children[61].children[0].focus()
    const d = p.doc.createElement('details')
    d.setAttribute('open', '')
    p.tbody.children[62].append(d)
    M.apply(p.doc)
    expect([60, 61, 62, 63].map(i => p.tbody.children[i].hidden)).toEqual([false, false, false, true])
    expect(p.button()!.textContent).toBe('More (54)')
  })
  it('a row that is not one of the list (data-more-skip) is neither counted nor hidden', () => {
    const p = page(25)
    const base = p.doc.createElement('tr')
    base.setAttribute('data-more-skip', '')
    p.tbody.append(base)
    M.apply(p.doc)
    expect([p.shown(), p.button()]).toEqual([26, undefined])
  })
  it('a new filter or sort starts again at 20', () => {
    const p = page(77)
    M.apply(p.doc)
    M.more(p.doc, 'k')
    M.reset('k')
    M.draw(p.doc, () => p.fill(77))
    expect(p.shown()).toBe(20)
  })
  it('each list has its own; forget drops those of a page left', () => {
    const p = page(77, 'panel waiting')
    M.apply(p.doc)
    M.more(p.doc, 'panel waiting')
    M.forget((k: string) => k.startsWith('panel '))
    M.apply(p.doc)
    expect(p.shown()).toBe(20)
  })
})

// ---------- the lists that are rendered as HTML say that they are lists ----------

const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i))
const lists = (html: string) => [...html.matchAll(/data-more="([^"]+)"/g)].map(m => m[1])

describe('the rendered lists', () => {
  it('which sandboxes are always shown: being made, under an action, or marked with a warning', () => {
    const quiet = { name: 'p9m-a', status: 'running', disk: { used: 1, limit: 2 }, egress: { waiting: 0 } }
    expect(P.mustShow(quiet)).toBe(false)
    expect(P.mustShow({ ...quiet, apps_stale: true, starting: true })).toBe(false)
    for (const over of [{ status: 'creating' }, { start_error: 'x' }, { apps_stale: true }, { not_moved: 'x' },
      { backup: { problem: 'x' } }, { disk: { used: 3, limit: 2, over: true } }, { egress: { waiting: 1 } }]) {
      expect(P.mustShow({ ...quiet, ...over })).toBe(true)
    }
  })
  it('the Overview: each of its long tables, the whole count in them, problems marked', () => {
    const list = many(30, i => ({ name: `p9m-s${i}`, owner: `u${i}@x`, status: 'running', disk: { used: 1, limit: 2, over: i === 29 }, backup: { enabled: true, problem: i === 28 ? 'failed' : null } }))
    const sum = { archived: 0, by_owner: list.map(s => ({ owner: s.owner, quota: 3, archived: 0 })), backups: { upkeep: null, deleted: many(30, i => ({ name: `p9m-d${i}`, owner: 'a', backups: 1 })) } }
    const admin = P.overviewHtml(sum, list, { isAdmin: true })
    expect(lists(admin)).toEqual(['ov-backups', 'ov-deleted', 'ov-owners'])
    expect(admin.match(/<tr data-keep>/g)).toHaveLength(1)
    const own = P.overviewHtml(sum, list, { isAdmin: false })
    expect(lists(own)).toEqual(['ov-mine'])
    expect(own.match(/<tr data-keep>/g)).toHaveLength(1)
    expect(lists(P.usersTable(many(30, i => ({ sub: `u${i}` }))))).toEqual(['ov-users'])
    expect(lists(P.removedNamesBox(many(30, i => ({ name: `n${i}` }))))).toEqual(['ov-names'])
  })
  it("the panel's: images of a repository (flagged ones shown), containers (those in trouble shown), backups", () => {
    const registry = P.registryTable({ registry: 'r', repos: [{ repo: 'shop/a', versions: ['clean', 'flagged'].map((state, i) => ({ digest: `sha256:${i}`, state, tags: [], findings: [] })) }] })
    expect(lists(registry)).toEqual(['panel registry shop/a'])
    expect(registry.match(/<tr data-keep>/g)).toHaveLength(1)
    const c = (state: string, status = state) => ({ name: state, state, status, image: 'i' })
    const containers = P.containersTable({ containers: [c('running'), c('exited'), c('restarting'), c('running', 'Up 2 min (unhealthy)')] })
    expect(lists(containers)).toEqual(['panel containers'])
    expect(containers.match(/<tr data-keep>/g)).toHaveLength(2)
    const backups = P.backupsSection({ enabled: true, schedule: { text: 't', time_zone: 'z' }, can: {}, backups: [{ id: '1', at: '2026-01-01T00:00:00Z' }] }, { name: 'p9m-a', shortName: (n: string) => n })
    expect(lists(backups)).toEqual(['panel backups'])
  })
  const t = (i: number) => ({ host: `h${i}.test`, port: 443, count: 1, first: '2026-01-01T00:00:00Z', last: '2026-01-01T00:00:00Z', connections: 1, sent: 1, received: 1, protocol: 'udp', address: '198.51.100.2' })
  const view = { filtered: 'yes', mode: 'monitor', base_list: { on: true, entries: [] }, may: { change: true, monitor: true, admin: true },
    waiting: many(30, t), refused: many(30, t), entries: many(30, t), destinations: many(30, t), dropped: many(30, t) }
  it('the Outgoing tab: every list, the headings with the whole count', () => {
    const html = E.egressTab(view)
    expect(lists(html)).toEqual(['panel waiting', 'panel refused', 'panel allowed', 'panel destinations', 'panel dropped'])
    expect(html).toContain('<h3>Waiting (30)</h3>')
    // the base list's line is no entry
    expect(html).toContain('<tr data-more-skip><td><details class="egress-base"')
    expect(lists(E.egressTab({ ...view, filtered: 'off' }))).toEqual(['panel kept'])
  })
  it('an entry just added is shown however far down it is', () => {
    const fresh = new Set([E.entryKeys(view)[29]])
    const table = (html: string) => html.split('data-more="panel allowed"')[1].split('</table>')[0]
    expect(table(E.egressTab(view, { fresh })).match(/<tr data-keep>/g)).toHaveLength(1)
    expect(table(E.egressTab(view))).not.toContain('data-keep')
  })
  it('containers that ended with an error are shown; a normal stop (0, 137, 143) is none', () => {
    const c = (code: number) => ({ name: `c${code}`, state: 'exited', status: `Exited (${code}) 2 hours ago`, image: 'i' })
    const html = P.containersTable({ containers: [0, 1, 137, 143, 2].map(c) })
    expect([...html.matchAll(/<tr data-keep><td>(c\d+)</g)].map(m => m[1])).toEqual(['c1', 'c2'])
  })
  it('Make these the allow list takes every destination, not only those shown', () => {
    expect(E.listPlan({ ...view, refused: [] }).allow).toHaveLength(30)
  })
  it("the admin's Outgoing traffic", () => {
    const x = (i: number) => ({ ...t(i), sandbox: 'p9m-a' })
    const html = E.adminWaiting({ waiting: many(30, x), refused: many(30, x) })
    expect(lists(html)).toEqual(['egress admin waiting', 'egress admin refused'])
    expect(html).toContain('Waiting for an admin (30)')
  })
})

describe('more.js', () => {
  it('is served, to the console and to the Hub, before the scripts that use it', async () => {
    const asset = (await import('../../routes/assets/[file]/GET')).default
    expect((await asset(new Request('http://x/assets/more.js'))).status).toBe(200)
    const { hubPage } = await import('../../services/hub/page')
    const hub = hubPage({ title: 't', viewer: { sub: 'a@x' } as never })
    expect(hub.indexOf('/assets/more.js')).toBeGreaterThan(-1)
    expect(hub.indexOf('/assets/more.js')).toBeLessThan(hub.indexOf('/assets/hub.js'))
  })
})
