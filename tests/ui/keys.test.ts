import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { SETUP_LINE } from '../../services/keys/server'

const K = createRequire(import.meta.url)('../../ui/keys.js')
const BASE = { since: '2027-01-01T10:00:00Z', last_used: null }
const WEB = { ...BASE, id: 'w', name: 'shop', kind: 'web', address: 'https://api.example.com/v1', auth: { as: 'bearer' } }
const GH = { ...BASE, id: 'g', name: 'gh', kind: 'github', repos: [{ repo: 'alice/shop', write: false }, { repo: 'alice/site', write: true }] }
const P9M = { ...BASE, id: 'p', name: 'office', kind: 'p9m', address: 'https://p9m.example.org', sandbox: 'p9m-far', certificate: false }
const DB = { ...BASE, id: 'd', name: 'db', kind: 'plain' }
const view = (o = {}) => ({ available: 'yes', keys: [] as object[], may: { set: true, remove: true }, ...o })
const used = (k: object, use = true) => ({ ...k, use })

describe("a sandbox's Keys tab", () => {
  it('each key with its tick, and where the sandbox finds those it may use', () => {
    const html = K.keysTab(view({ keys: [used(WEB), used(P9M), used(DB), used({ ...WEB, id: 'x', name: 'other' }, false)] }), { name: 'p9m-a' })
    for (const text of ['http://keys.p9m/web/shop', 'http://keys.p9m/p9m/office/mcp', 'http://keys.p9m/secret/db', 'href="/settings/keys?new=p9m-a"']) expect(html, text).toContain(text)
    expect(html).not.toContain('http://keys.p9m/web/other')
    expect([...html.matchAll(/data-key-use="(\w)"( checked)?/g)].map(m => [m[1], !!m[2]])).toEqual([['w', true], ['p', true], ['d', true], ['x', false]])
  })
  it('the lines for git only with a GitHub key; the first is the one keys.p9m itself tells', () => {
    expect([K.keysTab(view({ keys: [used(GH)] })), K.keysTab(view({ keys: [used(GH, false), used(WEB)] }))].map(h => h.includes('keys-setup'))).toEqual([true, false])
    expect(K.SETUP.split('\n')[0]).toBe(SETUP_LINE)
  })
  it("an admin on another's sandbox can untick only", () => {
    const html = K.keysTab(view({ keys: [used(WEB)], may: { set: false, remove: true } }))
    expect([html.includes('New key'), html.includes('disabled')]).toEqual([false, false])
    expect(K.keysTab(view({ keys: [used(WEB)], may: { set: false, remove: false } }))).toContain('disabled')
  })
  it('not available: says why; with no gateway the ticks can still be seen', () => {
    for (const available of ['gateway', 'service', 'locked']) expect(K.keysTab(view({ available, keys: [used(WEB)] })), available).toContain('class="warn"')
    expect([K.keysTab(view({ available: 'gateway', keys: [used(WEB)] })), K.keysTab(view({ available: 'service', keys: [used(WEB)] }))].map(h => h.includes('data-key-use'))).toEqual([true, false])
  })
  it('a message can be dismissed', () => { expect([K.keysTab(view(), { note: 'Saved.' }), K.keysTab(view())].map(h => h.includes('data-keys-dismiss'))).toEqual([true, false]) })
})
describe('the list and its form', () => {
  it('a row for each, as text', () => {
    const html = K.rows([{ ...WEB, name: '<b>', sandboxes: ['p9m-a', 'p9m-b'] }, { ...GH, sandboxes: [] }], { short: (n: string) => n.slice(4) })
    for (const text of ['&lt;b&gt;', 'a, b', 'alice/site</code> (read and write)', 'none', 'not yet', 'data-key-change="g"', 'data-key-delete="w"']) expect(html, text).toContain(text)
    expect(K.rows([])).toContain('No key yet')
  })
  it('a new one: the four kinds, each with its own fields; the secret is asked for', () => {
    const form = (kind: string, more = {}) => K.form({ draft: { kind, ...more }, sandboxes: ['p9m-a'] })
    expect([...form('web').matchAll(/type="radio" name="kind" value="(\w+)"/g)].map(m => m[1])).toEqual(['web', 'github', 'p9m', 'plain'])
    expect(form('web')).toMatch(/name="address"[^]*name="as"[^]*name="token" type="password"[^>]* required/)
    expect([form('web', { as: 'header' }).includes('name="header"'), form('web', { as: 'basic' }).includes('name="user"'), form('web').includes('name="user"')]).toEqual([true, true, false])
    expect(form('p9m')).toMatch(/as good as being in it[^]*name="certificate"/)
    for (const text of ['Contents: Read-only', 'Contents: Read and write', 'force', 'branch protection']) expect(form('github'), text).toContain(text)
  })
  it('what is no web service is said to go into the sandbox', () => {
    expect(K.form({ draft: { kind: 'plain' } })).toMatch(/class="warn">This one goes into the sandbox/)
    expect(K.form({ draft: { kind: 'web' } })).not.toContain('goes into the sandbox')
  })
  it('one that is there: its kind stays, its fields are filled in, its secret is not asked for', () => {
    const html = K.form({ key: { ...GH, sandboxes: ['p9m-b'] }, sandboxes: ['p9m-a', 'p9m-b'] })
    expect(html).toMatch(/name="read"[^>]*>alice\/shop<[^]*name="write"[^>]*>alice\/site</)
    expect([html.includes('name="kind"'), /name="token"[^>]* required/.test(html), /value="p9m-b" checked/.test(html), /value="p9m-a" checked/.test(html)]).toEqual([false, false, true, false])
  })
  it('what was typed is there again after an error, as text', () => {
    const html = K.form({ draft: { kind: 'web', name: 'a"b', token: 't"', sandboxes: ['p9m-a'] }, sandboxes: ['p9m-a'], error: '<i>no</i>' })
    for (const text of ['value="a&quot;b"', 'value="t&quot;"', 'value="p9m-a" checked', '&lt;i&gt;no']) expect(html, text).toContain(text)
  })
  it('the pattern of the name is one a browser takes', () => {
    const re = new RegExp(`^(?:${/pattern="([^"]+)"/.exec(K.form({}))![1]})$`, 'v')
    expect(['office', 'a', 'a-b', '-a', 'A', 'a.b'].map(n => re.test(n))).toEqual([true, true, true, false, false, false])
  })
})
describe('the fields as the API takes them', () => {
  const some = { name: ' n ', sandboxes: ['p9m-a'] }, all = { name: 'n', sandboxes: ['p9m-a'] }
  it('GitHub: addresses are taken for their repositories; no token: the one that is there stays', () => {
    expect(K.bodyOf({ ...some, kind: 'github', token: '  ', read: 'alice/shop\nhttps://github.com/alice/site.git, git@github.com:Alice/x\n\nalice/shop', write: 'alice/w' }))
      .toEqual({ ...all, kind: 'github', repos: [...['alice/shop', 'alice/site', 'Alice/x'].map(repo => ({ repo, write: false })), { repo: 'alice/w', write: true }] })
    expect(K.bodyOf({ ...some, read: '', write: 'a/b', token: ' t ' }, GH)).toEqual({ ...all, kind: 'github', repos: [{ repo: 'a/b', write: true }], token: 't' })
  })
  it('a web service, each way', () => {
    const web = { ...some, kind: 'web', address: ' https://a.b/v1 ', token: ' t ' }
    expect(K.bodyOf({ ...web, as: 'bearer' })).toEqual({ ...all, kind: 'web', address: 'https://a.b/v1', auth: { as: 'bearer' }, token: 't' })
    expect(K.bodyOf({ ...web, as: 'header', header: ' X-Key ' })).toMatchObject({ auth: { as: 'header', header: 'X-Key' }, token: 't' })
    expect(K.bodyOf({ ...web, as: 'basic', user: 'u' })).toMatchObject({ auth: { as: 'basic', user: 'u' }, token: ' t ' })
  })
  it('only a name or sandboxes changed: nothing else is sent; another address without the token is not', () => {
    const f = { ...some, address: 'https://api.example.com/v1/', as: 'bearer', token: '' }
    expect(K.bodyOf(f, WEB)).toEqual(all)
    expect(() => K.bodyOf({ ...f, address: 'https://evil.example' }, WEB)).toThrow(/again/)
    expect(() => K.bodyOf({ ...f, as: 'header', header: 'X' }, WEB)).toThrow(/again/)
    expect(() => K.bodyOf({ ...some, address: P9M.address, token: '', certificate: 'PEM' }, P9M)).toThrow(/again/)
    expect(K.bodyOf({ ...some, value: '' }, DB)).toEqual(all)
  })
  it('another p9m server, and a password with its lines', () => {
    expect(K.bodyOf({ ...some, kind: 'p9m', address: 'https://a.b', token: 't', certificate: ' PEM ' })).toEqual({ ...all, kind: 'p9m', address: 'https://a.b', token: 't', certificate: 'PEM\n' })
    expect(K.bodyOf({ ...some, kind: 'plain', value: ' a\nb ' })).toEqual({ ...all, kind: 'plain', value: ' a\nb ' })
  })
})

describe('what an action said (ui/app.js loadKeys, useKey)', () => {
  const src = fs.readFileSync('ui/app.js', 'utf8').replace(/\r\n/g, '\n')
  const from = src.indexOf('const keysPath = ')
  const code = `${src.slice(from, src.indexOf('// ---------- Settings → Keys', from))}\n;({ loadKeys, useKey })`
  function page() {
    const world = { selected: 'p9m-a', box: { innerHTML: '', isConnected: true, contains: () => false }, api: async (_path: string, _o?: { method: string }): Promise<unknown> => view({ keys: [used(WEB)] }) }
    const sandbox = { P9mKeys: K, esc: String, document: { activeElement: null }, $: () => world.box, api: (p: string, o?: { method: string }) => world.api(p, o), get selected() { return world.selected } }
    // The panel drawn anew: another, empty box, filled by a load of its own
    const redraw = async () => { world.box.isConnected = false; world.box = { ...world.box, innerHTML: '', isConnected: true }; await f.loadKeys(world.selected) }
    const f = vm.runInNewContext(code, sandbox) as { loadKeys(n: string): Promise<void>; useKey(t: unknown): Promise<void> }
    return { world, redraw, tick: (checked = true) => f.useKey({ checked, dataset: { keyUse: 'w' } }), ...f }
  }
  it('stays when the panel is drawn anew, an error too, until the next action', async () => {
    const p = page(), ok = p.world.api
    await p.tick(); await p.redraw()
    expect(p.world.box.innerHTML).toContain('may use it now')
    p.world.api = async (path, o) => { if (o) throw new Error('not here any more'); return ok(path) }
    await p.tick(false); await p.redraw()
    expect(p.world.box.innerHTML).toContain('not here any more')
    expect(p.world.box.innerHTML).not.toContain('may use it now')
  })
  it('is not shown at another sandbox, also when that one was opened before the answer came', async () => {
    const p = page(), ok = p.world.api
    await p.tick()
    p.world.selected = 'p9m-b'; await p.redraw()
    expect(p.world.box.innerHTML).not.toContain('may use it now')
    p.world.api = async (path, o) => { if (o) p.world.selected = 'p9m-a'; return ok(path) }
    await p.tick(); await p.redraw()
    expect(p.world.box.innerHTML).not.toContain('may use it now')
  })
  it('a load begun before the tick does not put the old list back', async () => {
    const p = page(), ok = p.world.api
    let old!: (v: unknown) => void
    p.world.api = () => new Promise(r => { old = r })
    const load = p.loadKeys('p9m-a')
    p.world.api = ok
    await p.tick()
    old(view()); await load
    expect(p.world.box.innerHTML).toContain('http://keys.p9m/web/shop')
  })
})
it('the lines for git wrap: none is cut off at the edge', () => {
  expect(/\.keys-setup \{([^}]*)\}/.exec(fs.readFileSync('ui/style.css', 'utf8'))![1]).toMatch(/white-space: pre-wrap; overflow-wrap: anywhere/)
})
