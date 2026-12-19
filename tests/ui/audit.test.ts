import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'
const A = createRequire(import.meta.url)('../../ui/audit.js')

describe('the filter in the query', () => {
  it('empty fields are left out, the rest in a fixed order', () => {
    expect(A.queryOf({ outcome: 'denied', actor: '  ', from: '2026-12-01', to: '', target: 'p9m-shop' }))
      .toBe('from=2026-12-01&target=p9m-shop&outcome=denied')
    expect(A.queryOf({})).toBe('')
  })
  it('action is kept as typed: a prefix keeps its dot', () => {
    expect(A.queryOf({ action: 'token.' })).toBe('action=token.')
    expect(A.queryOf({ action: 'sandbox.files.upload' })).toBe('action=sandbox.files.upload')
  })
  it('values are encoded; unknown keys are not sent', () => {
    expect(A.queryOf({ actor: 'a+b@x.test', target: 'a&b=c', evil: 'x' })).toBe('actor=a%2Bb%40x.test&target=a%26b%3Dc')
  })
  it('paging and the format come after the filter', () => {
    expect(A.queryOf({ action: 'login.' }, { before: 120, limit: 100 })).toBe('action=login.&before=120&limit=100')
    expect(A.queryOf({}, { format: 'csv' })).toBe('format=csv')
  })
  it("the API's query: any part of a value, the looks at the log only when the box is checked", () => {
    expect(A.apiQuery({})).toBe('match=contains&views=hide')
    expect(A.apiQuery({ actor: 'anna', views: 'show' }, { before: 5 })).toBe('actor=anna&match=contains&before=5')
    expect(A.queryOf(A.filterOf('?views=show&actor=anna'))).toBe('actor=anna&views=show')
  })
  it('read back from the address: only the filter keys, trimmed', () => {
    expect(A.filterOf('?actor=a%40x.test&action=token.&before=5&x=1&target=')).toEqual({ actor: 'a@x.test', action: 'token.' })
    expect(A.queryOf(A.filterOf('?ip=203.0.113.7&outcome=failed'))).toBe('outcome=failed&ip=203.0.113.7')
  })
})

describe('who did it', () => {
  it('names the way in for each via', () => {
    expect(A.whoText({ sub: 'admin', role: 'admin', via: 'admin-token' })).toBe('admin (admin token)')
    expect(A.whoText({ sub: 'a@x.test', role: 'user', via: 'token', token_id: '0a1b2c3d4e5f6a7b' })).toBe('a@x.test (token 0a1b2c3d4e5f6a7b)')
    expect(A.whoText({ sub: 'a@x.test', via: 'token', token_id: '0a1b', scope: 'p9m-shop' })).toBe('a@x.test (token 0a1b, for p9m-shop)')
    expect(A.whoText({ sub: 'boss@x.test', role: 'admin', via: 'session' })).toBe('boss@x.test (signed in)')
    expect(A.whoText({ sub: 'a@x.test', role: 'user', via: 'user-session' })).toBe("a@x.test (signed in, users' page)")
    expect(A.whoText({ sub: 'a@x.test', via: 'one-time' })).toBe('a@x.test (one-time link)')
    expect(A.whoText({ sub: 'a@x.test', via: 'registry-password', scope: 'p9m-shop' })).toBe('a@x.test (registry password, p9m-shop)')
  })
  it('system and anonymous by themselves', () => {
    expect(A.whoText({ sub: 'system' })).toBe('system')
    expect(A.whoText({ sub: 'anonymous' })).toBe('anonymous')
    expect(A.whoText(undefined)).toBe('—')
    // An admin a sandbox's owner is not told the name of (the lock, the outgoing rules)
    expect(A.whoText({ role: 'admin' })).toBe('an admin')
  })
  it('a via it does not know is shown as it is', () => {
    expect(A.whoText({ sub: 'x', via: 'carrier-pigeon' })).toBe('x (carrier-pigeon)')
  })
})

describe('the chain line', () => {
  it('while the check runs', () => {
    expect(A.chainLine({ checking: true })).toEqual({ text: 'checking the chain…', cls: 'muted', retry: false })
  })
  it('whole, with the last seq', () => {
    expect(A.chainLine({ ok: true, events: 18234, first_seq: 1, last_seq: 18234, after_prune: false })).toEqual({ text: 'chain whole up to #18234 ✓', cls: 'ok', retry: false })
  })
  it('whole after a prune', () => {
    expect(A.chainLine({ ok: true, events: 200, first_seq: 18035, last_seq: 18234, after_prune: true }))
      .toEqual({ text: 'chain whole from #18035 up to #18234 ✓ (older events pruned)', cls: 'ok', retry: false })
  })
  it('broken: where, in the error style', () => {
    expect(A.chainLine({ ok: false, broken: { file: '2026-12.jsonl', line: 42, reason: 'hash' } }))
      .toEqual({ text: 'chain broken at 2026-12.jsonl line 42 (its hash does not match)', cls: 'error', retry: false })
  })
  it('nothing to check yet', () => {
    expect(A.chainLine({ ok: true, events: 0, first_seq: null, last_seq: null, after_prune: false })).toEqual({ text: 'nothing to check yet', cls: 'muted', retry: false })
  })
  it('the check failed: say so, offer Retry', () => {
    expect(A.chainLine({ error: 'The audit log is unreadable' })).toEqual({ text: 'chain not checked: The audit log is unreadable', cls: 'error', retry: true })
  })
})

describe('outcome labels', () => {
  it('ok, denied, failed', () => {
    expect(A.outcomeOf('ok')).toEqual({ text: 'ok', cls: 'ok' })
    expect(A.outcomeOf('denied')).toEqual({ text: 'denied', cls: 'warn' })
    expect(A.outcomeOf('failed')).toEqual({ text: 'failed', cls: 'error' })
    expect(A.outcomeOf('odd')).toEqual({ text: 'odd', cls: '' })
  })
})

describe('what the page says above the table', () => {
  it('the log is off, or cannot be opened: head is null', () => {
    expect(A.logState({ events: [], head: null }, false)).toEqual({ note: 'The audit log is off (AUDIT_LOG), or it cannot be opened: the server\'s log says which.', empty: null })
  })
  it('an empty log', () => {
    expect(A.logState({ events: [], head: { seq: 0, hash: '0' } }, false)).toEqual({ note: null, empty: 'Nothing recorded yet.' })
  })
  it('a filter that matches nothing', () => {
    expect(A.logState({ events: [], head: { seq: 9, hash: 'h' } }, true)).toEqual({ note: null, empty: 'Nothing matches this filter.' })
  })
  it('only hidden looks at the log are there: not an empty log', () => {
    expect(A.logState({ events: [], head: { seq: 3, hash: 'h' } }, false)).toEqual({ note: null, empty: 'Nothing matches this filter.' })
  })
  it('events: nothing to say', () => {
    expect(A.logState({ events: [{}], head: { seq: 9, hash: 'h' } }, false)).toEqual({ note: null, empty: null })
  })
})

describe('a row', () => {
  it('the target with its owner', () => {
    expect(A.targetText({ kind: 'sandbox', name: 'p9m-shop', owner: 'a@x.test' })).toBe('p9m-shop (a@x.test)')
    expect(A.targetText({ kind: 'token', name: 'ci-2' })).toBe('ci-2')
    expect(A.targetText(undefined)).toBe('—')
  })
  it("time in the browser's zone, the UTC value for the title", () => {
    const at = '2026-12-15T10:42:07.123Z'
    const d = new Date(at)
    const p = (n: number) => String(n).padStart(2, '0')
    const local = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    expect(A.timeOf(at)).toEqual({ text: local, title: '2026-12-15 10:42:07 UTC' })
    expect(A.timeOf('not a time')).toEqual({ text: 'not a time', title: '' })
  })
  it('every field of the event, detail as key: value lines, the hash', () => {
    const e = {
      v: 1, seq: 7, at: '2026-12-15T10:42:07.123Z', action: 'token.create', outcome: 'ok', status: 201, channel: 'api',
      actor: { sub: 'a@x.test', role: 'user', via: 'session' }, ip: '203.0.113.7', target: { kind: 'token', name: 'ci-2', owner: 'a@x.test' },
      detail: { sandbox: 'p9m-shop', expires_in: '90d' }, prev: 'p'.repeat(64), hash: 'h'.repeat(64),
    }
    expect(A.fieldsOf(e)).toEqual([
      ['seq', '7'], ['at', '2026-12-15T10:42:07.123Z'], ['action', 'token.create'], ['outcome', 'ok'], ['status', '201'], ['channel', 'api'],
      ['actor', 'a@x.test'], ['role', 'user'], ['via', 'session'], ['ip', '203.0.113.7'],
      ['target', 'token ci-2'], ['owner', 'a@x.test'],
      ['detail', 'sandbox: p9m-shop\nexpires_in: 90d'],
      ['prev', 'p'.repeat(64)], ['hash', 'h'.repeat(64)],
    ])
  })
  it('fields an event does not have are left out', () => {
    expect(A.fieldsOf({ seq: 1, at: 'x', action: 'audit.recovered', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, prev: '0', hash: 'h' }))
      .toEqual([['seq', '1'], ['at', 'x'], ['action', 'audit.recovered'], ['outcome', 'ok'], ['channel', 'system'], ['actor', 'system'], ['prev', '0'], ['hash', 'h']])
  })
})

describe("the panel's Activity", () => {
  it("the ten latest, without the admin's own reads of this list", () => {
    const ev = (seq: number, action: string) => ({ seq, action })
    const list = [ev(30, 'sandbox.audit.read'), ...Array.from({ length: 12 }, (_, i) => ev(29 - i, 'sandbox.start'))]
    expect(A.activityOf(list).map((e: { seq: number }) => e.seq)).toEqual([29, 28, 27, 26, 25, 24, 23, 22, 21, 20])
  })
  it('an empty list says why: nothing at all, or only the hidden reads', () => {
    expect(A.activityEmpty([])).toBe('Nothing recorded yet.')
    expect(A.activityEmpty([{ seq: 3, action: 'sandbox.audit.read' }, { seq: 2, action: 'sandbox.audit.read' }])).toBe('No recent activity.')
    expect(A.activityEmpty([{ seq: 3, action: 'sandbox.start' }])).toBe(null)
  })
  it('what a render of the panel does: read once per opening, a failure stays until Retry', () => {
    // Opened: Loading… and the read
    expect(A.activityStep({ read: false, failed: null, cached: false })).toEqual({ show: 'loading', fetch: true })
    // Opened again later: the last list at once, and a fresh read
    expect(A.activityStep({ read: false, failed: null, cached: true })).toEqual({ show: 'events', fetch: true })
    // A refresh while the read is on its way, or after it
    expect(A.activityStep({ read: true, failed: null, cached: false })).toEqual({ show: 'loading', fetch: false })
    expect(A.activityStep({ read: true, failed: null, cached: true })).toEqual({ show: 'events', fetch: false })
    // It failed: the error (with Retry) on every refresh, never a read by itself
    expect(A.activityStep({ read: true, failed: 'HTTP 500', cached: false })).toEqual({ show: 'error', fetch: false })
    expect(A.activityStep({ read: true, failed: 'HTTP 500', cached: true })).toEqual({ show: 'error', fetch: false })
  })
  it('the link to the rest: the page filtered to that target', () => {
    expect(A.pageLink('p9m-shop')).toBe('/settings/audit?target=%22p9m-shop%22')
  })
})

// A minimal document: what audit.js's el() uses
type Node = { tag: string; attrs: Record<string, string>; kids: Node[]; className: string; textContent: string; setAttribute(k: string, v: string): void; append(...k: unknown[]): void }
const fakeDoc = {
  createElement(tag: string): Node {
    const n: Node = { tag, attrs: {}, kids: [], className: '', textContent: '', setAttribute(k, v) { n.attrs[k] = v }, append(...k) { for (const x of k) if (typeof x === 'object') n.kids.push(x as Node) } }
    return n
  },
}

describe("the page's table", () => {
  it("a row starts with the event's ID, as the chain line counts them; a message spans every column", () => {
    const tr = A.eventRow(fakeDoc, { seq: 223, at: '2026-12-15T10:00:00.000Z', action: 'sandbox.start', outcome: 'ok' }) as Node
    expect(tr.kids[0]).toMatchObject({ className: 'audit-id', textContent: '#223' })
    for (const row of [A.detailRow(fakeDoc, { seq: 1 }), A.messageRow(fakeDoc, 'x')] as Node[]) expect(row.kids[0].attrs.colspan).toBe(String(tr.kids.length))
  })
})

describe("the page's table on a narrow screen (each row stacked: the browser's table roles are lost)", () => {
  const e = { seq: 3, at: '2026-12-15T10:00:00.000Z', action: 'sandbox.start', outcome: 'ok', actor: { sub: 'a@x.test' }, target: { kind: 'sandbox', name: 'p9m-a' } }
  it('says row and cell itself', () => {
    const tr = A.eventRow(fakeDoc, e) as Node
    expect(tr.attrs.role).toBe('row')
    expect(tr.kids.map(td => td.attrs.role)).toEqual(['cell', 'cell', 'cell', 'cell', 'cell', 'cell'])
    for (const row of [A.detailRow(fakeDoc, e), A.messageRow(fakeDoc, 'Loading…')] as Node[]) {
      expect(row.attrs.role).toBe('row')
      expect(row.kids[0].attrs.role).toBe('cell')
    }
  })
})

describe("a sandbox's name in the table opens its panel", () => {
  it('a sandbox target links to All sandboxes with it open; another kind or a strange name gets no link', () => {
    expect(A.targetHref({ kind: 'sandbox', name: 'p9m-shop' })).toBe('/admin?open=p9m-shop')
    expect(A.targetHref({ kind: 'token', name: 'ci-2' })).toBeNull()
    expect(A.targetHref({ kind: 'sandbox', name: '"><x' })).toBeNull()
    expect(A.targetHref(undefined)).toBeNull()
  })
  it('the row has the link, its text the name and owner', () => {
    const tr = A.eventRow(fakeDoc, { seq: 4, at: '2026-12-15T10:00:00.000Z', action: 'sandbox.start', outcome: 'ok', target: { kind: 'sandbox', name: 'p9m-a', owner: 'a@x.test' } }) as Node
    const a = tr.kids[4].kids[0]
    expect(a).toMatchObject({ tag: 'a', textContent: 'p9m-a (a@x.test)' })
    expect(a.attrs.href).toBe('/admin?open=p9m-a')
  })
})
