import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { SETUP_LINE } from '../../services/keys/server'

const K = createRequire(import.meta.url)('../../ui/keys.js')
const view = (o = {}) => ({ available: 'yes', github: null, p9m: [], may: { set: true, remove: true }, ...o })
const HELD = { repos: [{ repo: 'alice/shop', write: false }, { repo: 'alice/site', write: true }], since: '2027-01-01T10:00:00Z', last_used: null }

describe('the Keys tab', () => {
  it('nothing there: the form asks for a token, and nothing can be removed', () => {
    const html = K.keysTab(view())
    expect(html).toContain('No token is here')
    expect(html).toMatch(/<input [^>]*name="token" type="password"[^>]* required>/)
    expect(html).not.toContain('data-keys-remove')
  })
  it('one there: its repositories and when; the token is asked for only to change it', () => {
    const html = K.keysTab(view({ github: HELD }))
    expect(html).toContain('<code>alice/shop</code> (read)')
    expect(html).toContain('<code>alice/site</code> (read and write)')
    expect(html).toMatch(/name="read"[^>]*>alice\/shop<[^]*name="write"[^>]*>alice\/site</)
    expect(html).toContain('not used yet')
    expect(html).toContain('data-keys-remove')
    expect(html).not.toMatch(/name="token"[^>]* required>/)
  })
  it('an admin on another\'s sandbox: no form, only Remove', () => {
    const html = K.keysTab(view({ github: HELD, may: { set: false, remove: true } }))
    expect([html.includes('data-keys-form'), html.includes('data-keys-remove')]).toEqual([false, true])
  })
  it('what was typed and not saved is there again, as text', () => {
    const html = K.keysTab(view(), { draft: { token: 'a"b', read: '</textarea><b>', write: '' }, error: '<i>no</i>' })
    expect(html).toContain('value="a&quot;b"')
    expect(html).not.toMatch(/<b>"|<i>no/)
    expect(html).toContain('&lt;/textarea&gt;')
  })
  it('not available: says why, no form', () => {
    for (const available of ['gateway', 'service']) {
      const html = K.keysTab(view({ available }))
      expect([html.includes('data-keys-form'), html.includes('class="warn"')]).toEqual([false, true])
    }
  })
  it('names the permission each choice needs at GitHub, and what a write right means', () => {
    const html = K.keysTab(view())
    for (const text of ['Contents: Read-only', 'Contents: Read and write', 'force', 'branch protection']) expect(html, text).toContain(text)
  })
  it('the line for git is the one keys.p9m itself tells', () => { expect(K.SETUP.split('\n')[0]).toBe(SETUP_LINE) })
})
it('the fields as the API takes them: addresses are taken for their repositories', () => {
  expect(K.githubBody({ token: '  ', read: 'alice/shop\nhttps://github.com/alice/site.git, git@github.com:Alice/x\n\nalice/shop', write: 'alice/w' }))
    .toEqual({ repos: [...['alice/shop', 'alice/site', 'Alice/x'].map(repo => ({ repo, write: false })), { repo: 'alice/w', write: true }] })
  expect(K.githubBody({ token: ' t ', read: '', write: 'a/b' })).toEqual({ repos: [{ repo: 'a/b', write: true }], token: 't' })
})

describe('what an action said (ui/app.js loadKeys, saveKey)', () => {
  const src = fs.readFileSync('ui/app.js', 'utf8').replace(/\r\n/g, '\n')
  const from = src.indexOf('const keysPath = ')
  const code = `${src.slice(from, src.indexOf('// ---------- outgoing traffic', from))}\n;({ loadKeys, saveKey, removeKey })`
  function page() {
    const world = { selected: 'p9m-a', box: { innerHTML: '', isConnected: true, contains: () => false }, api: async (_path: string, _o?: { method: string }): Promise<unknown> => view({ github: HELD }) }
    const sandbox = { P9mKeys: K, esc: String, shortName: String, confirmDialog: async () => true, document: { activeElement: null },
      FormData: class { *[Symbol.iterator]() { yield ['read', 'alice/shop']; yield ['token', ''] } },
      $: () => world.box, api: (p: string, o?: { method: string }) => world.api(p, o), get selected() { return world.selected } }
    const form = { querySelector: () => ({ disabled: false }) }
    // The panel drawn anew: another, empty box, filled by a load of its own
    const redraw = async () => { world.box.isConnected = false; world.box = { ...world.box, innerHTML: '', isConnected: true }; await f.loadKeys(world.selected) }
    const f = vm.runInNewContext(code, sandbox) as { loadKeys(n: string): Promise<void>; saveKey(f: unknown): Promise<void>; removeKey(b: unknown): Promise<void> }
    return { world, form, redraw, ...f }
  }
  it('stays when the panel is drawn anew, an error too, until the next action', async () => {
    const p = page(), ok = p.world.api
    await p.saveKey(p.form); await p.redraw()
    expect(p.world.box.innerHTML).toContain('Saved.')
    p.world.api = async (path, o) => { if (o) throw new Error('not fine-grained'); return ok(path) }
    await p.saveKey(p.form); await p.redraw()
    expect(p.world.box.innerHTML).toContain('not fine-grained')
    expect(p.world.box.innerHTML).not.toContain('Saved.')
    p.world.api = ok
    await p.removeKey({}); await p.redraw()
    expect(p.world.box.innerHTML).toContain('Removed.')
    expect(p.world.box.innerHTML).not.toContain('not fine-grained')
  })
  it("is not shown at another sandbox, also when that one was opened before the answer came", async () => {
    const p = page(), ok = p.world.api
    await p.saveKey(p.form)
    p.world.selected = 'p9m-b'; await p.redraw()
    expect(p.world.box.innerHTML).not.toContain('Saved.')
    p.world.api = async (path, o) => { if (o) p.world.selected = 'p9m-a'; return ok(path) }
    await p.saveKey(p.form); await p.redraw()
    expect(p.world.box.innerHTML).not.toContain('Saved.')
  })
  it('a load begun before the save does not put the old list back', async () => {
    const p = page(), ok = p.world.api
    let old!: (v: unknown) => void
    p.world.api = () => new Promise(r => { old = r })
    const load = p.loadKeys('p9m-a')
    p.world.api = ok
    await p.saveKey(p.form)
    old(view()); await load
    expect(p.world.box.innerHTML).toContain('<code>alice/shop</code>')
  })
  it('can be dismissed', () => {
    expect(K.keysTab(view(), { note: 'Saved.' })).toContain('data-keys-dismiss')
    expect(K.keysTab(view())).not.toContain('data-keys-dismiss')
  })
})
it('the lines for git wrap: none is cut off at the edge', () => {
  expect(/\.keys-setup \{([^}]*)\}/.exec(fs.readFileSync('ui/style.css', 'utf8'))![1]).toMatch(/white-space: pre-wrap; overflow-wrap: anywhere/)
})

describe('other p9m servers', () => {
  const OFFICE = { entry: 'office', address: 'https://p9m.example.org', sandbox: 'p9m-far', certificate: false, since: '2027-01-01T10:00:00Z', last_used: null }
  it('each with its addresses in the sandbox and its own Remove; the form says what the token opens', () => {
    const html = K.keysTab(view({ p9m: [OFFICE] }))
    for (const text of ['http://keys.p9m/p9m/office/mcp', 'p9m-far', 'data-keys-server-remove="office"', 'as good as being in it']) expect(html, text).toContain(text)
  })
  it("an admin on another's sandbox: only Remove", () => {
    const html = K.keysTab(view({ p9m: [OFFICE], may: { set: false, remove: true } }))
    expect([html.includes('data-keys-server-form'), html.includes('data-keys-server-remove')]).toEqual([false, true])
  })
  it('the two forms keep their own drafts, as text', () => {
    const html = K.keysTab(view(), { draft: { token: 'one', p9m: { token: 'two"', address: '<b>' } } })
    for (const text of ['value="one"', 'value="two&quot;"', 'value="&lt;b&gt;"']) expect(html).toContain(text)
  })
  it('the pattern of the name is one a browser takes', () => {
    const re = new RegExp(`^(?:${/pattern="([^"]+)"/.exec(K.keysTab(view()))![1]})$`, 'v')
    expect(['office', 'a', 'a-b', '-a', 'A', 'a.b'].map(n => re.test(n))).toEqual([true, true, true, false, false, false])
  })
  it('the fields as the API takes them', () => { expect(K.serverBody({ entry: 'x', address: ' https://a.b ', token: ' t ', certificate: ' ' })).toEqual({ address: 'https://a.b', token: 't' }) })
})
