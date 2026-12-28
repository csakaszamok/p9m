import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import vm from 'vm'

const source = fs.readFileSync(path.join(process.cwd(), 'ui', 'invite.js'), 'utf8')
const CODE = 'c'.repeat(43)
const GIVEN = { name: 'phone', owner: 'ann@x.test', file: 'TUk=', password: 'abcd-efgh-jkmn-pqrs' }

/** ui/invite.js on a fake page: fake elements by their selector */
function open(o: { hash?: string; ua?: string; touch?: number; answers?: Record<string, [number, unknown]>; kept?: Map<string, string>; now?: number } = {}) {
  const els = new Map<string, any>()
  const el = (key: string, dataset: Record<string, string> = {}) => {
    const on: Record<string, (e: unknown) => unknown> = {}
    const e: any = { key, dataset, hidden: true, textContent: '', attrs: {} as Record<string, string>, setAttribute: (k: string, v: string) => { e.attrs[k] = v }, addEventListener: (t: string, f: any) => { on[t] = f }, click: () => on.click?.({ target: e }) }
    return e
  }
  const $ = (s: string) => { if (!els.has(s)) els.set(s, el(s)); return els.get(s) }
  const steps = ['iphone', 'android', 'windows', 'mac'].map(d => el(d, { steps: d })), buttons = ['iphone', 'android', 'windows', 'mac'].map(d => el(d, { device: d }))
  const kept = o.kept ?? new Map<string, string>(), sent: [string, unknown][] = []
  const fetch = vi.fn(async (url: string, init: { body: string }) => {
    sent.push([url, JSON.parse(init.body)])
    const a = o.answers?.[url]
    if (!a) throw new TypeError('Failed to fetch')
    return { ok: a[0] < 300, status: a[0], json: async () => a[1] }
  })
  vm.runInNewContext(source, {
    document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} }, querySelector: $, querySelectorAll: (s: string) => s === '[data-steps]' ? steps : buttons }, window: { addEventListener: () => {} },
    P9mPanel: { certificateFile: () => 'p9m-x.p12' }, Blob: class {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }, setTimeout: () => 0,
    location: { hash: o.hash ?? `#${CODE}`, origin: 'https://p9m.x.test' }, navigator: { userAgent: o.ua ?? 'Windows NT 10.0', maxTouchPoints: o.touch ?? 0 }, fetch,
    sessionStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) },
    Date: { now: () => o.now ?? 1000 },
  })
  return { $, sent, kept, shown: () => steps.find(s => !s.hidden)?.key, settle: () => new Promise(r => setTimeout(r, 5)) }
}
const LOOK = { '/invite/look': [200, { name: 'phone', owner: 'ann@x.test' }] as [number, unknown] }

describe('ui/invite.js', () => {
  it('shows the steps of the device it is opened on', () => {
    expect(open({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }).shown()).toBe('iphone')
    expect(open({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', touch: 5 }).shown()).toBe('iphone')
    expect(open({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }).shown()).toBe('mac')
    expect(open({ ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' }).shown()).toBe('android')
    expect(open().shown()).toBe('windows')
  })

  it('opening it only looks; the button takes the certificate, and a reload still shows it', async () => {
    const p = open({ answers: { ...LOOK, '/invite': [201, GIVEN] } })
    await p.settle()
    expect(p.sent).toEqual([['/invite/look', { code: CODE }]])
    expect(p.$('[data-invite-state]').textContent).toContain('ann@x.test')
    p.$('[data-invite-get]').click()
    await p.settle()
    expect(p.$('[data-invite-password]').textContent).toBe(GIVEN.password)
    expect(p.$('[data-invite-after]').hidden).toBe(false)
    const again = open({ kept: p.kept })
    expect([again.sent, again.$('[data-invite-password]').textContent]).toEqual([[], GIVEN.password])
    // Not for another link, nor for ever
    expect(open({ kept: new Map(p.kept), hash: '#other' }).$('[data-invite-password]').textContent).toBe('')
    expect(open({ kept: new Map(p.kept), now: 1000 + 3600_000 }).$('[data-invite-password]').textContent).toBe('')
    again.$('[data-invite-done]').click()
    expect([p.kept.size, again.$('[data-invite-password]').textContent]).toEqual([0, ''])
    expect(again.$('[data-invite-state]').textContent).toMatch(/Close the browser.*open https:\/\/p9m\.x\.test again.*choose the new one/)
  })

  it('one for the apps of a sandbox: says which, and that the app is what to open', async () => {
    const of = { sandbox: 'p9m-shop' }
    const p = open({ answers: { '/invite/look': [200, { ...LOOK['/invite/look'][1] as object, ...of }], '/invite': [201, { ...GIVEN, ...of }] } })
    await p.settle()
    expect(p.$('[data-invite-state]').textContent).toContain('it opens the apps of p9m-shop')
    p.$('[data-invite-get]').click()
    await p.settle()
    p.$('[data-invite-done]').click()
    expect(p.$('[data-invite-state]').textContent).toContain('the address of the app')
  })

  it('one for a program: the .pem alone, with nothing to install', async () => {
    const of = { sandbox: 'p9m-shop', program: true }
    const p = open({ answers: { '/invite/look': [200, { ...LOOK['/invite/look'][1] as object, ...of }], '/invite': [201, { ...GIVEN, ...of }] } })
    await p.settle()
    expect(p.$('[data-invite-state]').textContent).toContain('works in p9m-shop')
    p.$('[data-invite-get]').click()
    await p.settle()
    expect(p.kept.size).toBe(1)
    p.$('[data-invite-pem]').click()
    expect(p.kept.size, 'a key without a password does not stay').toBe(0)
    expect([p.$('[data-invite-install]').hidden, p.$('[data-invite-devices]').hidden, p.$('[data-invite-program]').open, p.shown()]).toEqual([true, true, true, undefined])
    const phone = open({ answers: { ...LOOK, '/invite': [201, GIVEN] } })
    await phone.settle()
    expect([phone.$('[data-invite-install]').hidden, phone.$('[data-invite-program]').open, phone.shown()]).toEqual([false, false, 'windows'])
  })

  it('says so when the link is used, is not whole, or the server is down', async () => {
    const used = open({ answers: { '/invite/look': [410, { error: 'This link does not work' }] } })
    await used.settle()
    expect(used.$('[data-invite-state]').textContent).toMatch(/does not work.*for a new one/)
    expect(open({ hash: '' }).$('[data-invite-state]').textContent).toMatch(/not whole/)
    const down = open()
    await down.settle()
    expect(down.$('[data-invite-state]').textContent).toMatch(/does not answer/)
    // The answer lost on the way: the certificate may have been made
    const lost = open({ answers: LOOK })
    await lost.settle()
    lost.$('[data-invite-get]').click()
    await lost.settle()
    expect(lost.$('[data-invite-error]').textContent).toMatch(/does not answer.*a new one/)
    expect(lost.$('[data-invite-after]').hidden).toBe(true)
  })
})
