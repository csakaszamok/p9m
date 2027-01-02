import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { SANDBOX_VIEW_BODY } from '../../services/ui/layout'

const P = createRequire(import.meta.url)('../../ui/panel.js')
/** The form as it opens */
const OPENED = { name: '', runtime: 'sysbox', template: 'empty', idle_timeout: '30m', deep_sleep_after: '7d', cpus: '', memory: '', ssh_keys: '' }
const BEGINS = { idle_timeout: '30m', deep_sleep_after: '7d' }

describe('what the New dialog asks for', () => {
  const body = (more = {}, inner = false) => P.newSandboxBody({ ...OPENED, ...more }, inner, BEGINS)
  it('no name is ever sent: the server gives it', () => {
    expect(body()).toEqual({ create_inner_stack: false, runtime: 'sysbox', template: 'empty' })
    expect(body({ name: 'shop' })).not.toHaveProperty('name')
  })
  it('only what was changed of the rest', () => {
    expect(body({ idle_timeout: '2h', cpus: '1', memory: '2g', ssh_keys: 'ssh-ed25519 A\r\n\n ssh-ed25519 B ' }, true))
      .toEqual({ create_inner_stack: true, stack_in_background: true, runtime: 'sysbox', template: 'empty', idle_timeout: '2h', cpus: '1', memory: '2g', ssh_keys: ['ssh-ed25519 A', 'ssh-ed25519 B'] })
  })
})

describe('the dialog itself', () => {
  const dialog = /<dialog data-new-dialog[\s\S]*?<\/dialog>/.exec(SANDBOX_VIEW_BODY)![0]
  it('has no name field, and nothing about a name', () => {
    expect(dialog).not.toMatch(/name="name"|data-name|>Name\b|picks a name|URLs look like/)
  })
})

// ui/app.js submitNew, run with what it reaches for stubbed
describe('Create (ui/app.js submitNew)', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'ui/app.js'), 'utf8').replace(/\r\n/g, '\n')
  const from = src.indexOf('async function submitNew(')
  const code = `${src.slice(from, src.indexOf('\n}\n', from) + 2)}\nsubmitNew`
  const tick = () => new Promise(r => setTimeout(r, 0))

  function page() {
    const pending = new Map<string, number>()
    const posts: { body: Record<string, unknown>, answer: (name: string) => void, fail: (text: string) => void }[] = []
    const error = { textContent: '', hidden: true }
    const dialog = { open: true, close() { this.open = false }, showModal() { this.open = true } }
    const fields = { cpus: { type: 'text', value: '' }, template: { type: 'select-one', value: 'empty' } }
    const form = { elements: fields, create_inner_stack: { checked: true }, reset() { fields.cpus.value = '' } }
    const seen = { rows: [] as string[], reads: 0, held: false }
    const context: Record<string, any> = {
      P9mPanel: P, prefix: 'p9m', pending, before: new Map(), me: 'ann@x', listLoaded: true, selected: null, sandboxes: [],
      $: (q: string) => q === '[data-new-dialog]' ? dialog : error,
      newFormData: () => ({ ...OPENED, cpus: fields.cpus.value }), sleepBegins: () => BEGINS,
      renderRows: () => { seen.rows = P.pendingRows(context.sandboxes, pending, context.before, context.me) },
      openDetails: async (name: string) => { context.selected = name },
      details: { leave: async () => { context.selected = null } },
      applyRuntime: () => {}, showPanel: () => {}, onLocalClock: (s: unknown) => s,
      loadList: async () => { seen.reads++ },
      api: (p: string, o?: { body: string }) => o
        ? new Promise((resolve, reject) => posts.push({ body: JSON.parse(o.body), answer: name => resolve({ name }), fail: text => reject(new Error(text)) }))
        : seen.held ? new Promise(() => {}) : Promise.resolve({ name: decodeURIComponent(p.split('/').pop()!), status: 'running' }),
    }
    const submit = vm.runInNewContext(code, context)
    const create = (cpus = '') => {
      fields.cpus.value = cpus
      dialog.open = true
      return submit({ submitter: { value: 'create' }, preventDefault() {}, target: form }) as Promise<void>
    }
    return { context, pending, posts, error, dialog, fields, seen, create }
  }

  it('sends no name, and its row has none until the answer says which', async () => {
    const p = page()
    const done = p.create()
    expect(p.posts[0]!.body).not.toHaveProperty('name')
    expect([p.seen.rows, p.context.selected]).toEqual([['p9m-(new)'], 'p9m-(new)'])
    p.posts[0]!.answer('p9m-k3x9q2')
    await done
    expect([p.seen.rows, p.context.selected, p.pending.size]).toEqual([[], 'p9m-k3x9q2', 0])
  })
  it('a failed one leaves no row, keeps what was typed, and reads the list again', async () => {
    const p = page()
    const done = p.create('3')
    p.posts[0]!.fail('No room')
    await done
    expect([p.seen.rows, p.pending.size, p.context.selected, p.seen.reads]).toEqual([[], 0, null, 1])
    expect([p.dialog.open, p.fields.cpus.value, p.error.textContent, p.error.hidden]).toEqual([true, '3', 'No room', false])
  })
  it('two at once keep their own rows, whichever answers first', async () => {
    const p = page()
    const first = p.create(), second = p.create()
    expect(p.seen.rows).toEqual(['p9m-(new)', 'p9m-(new 2)'])
    p.posts[1]!.answer('p9m-bbbbbb')
    await second
    expect([[...p.pending.keys()], p.context.selected]).toEqual([['p9m-(new)'], 'p9m-bbbbbb'])
    p.posts[0]!.answer('p9m-aaaaaa')
    await first
    // The page of the second one stays
    expect([p.pending.size, p.context.selected]).toEqual([0, 'p9m-bbbbbb'])
  })
  it('one asked for after another was answered, before the list has that one: each keeps a row', async () => {
    const p = page()
    p.seen.held = true
    void p.create()
    p.posts[0]!.answer('p9m-aaaaaa')
    await tick()
    void p.create()
    // The list brings the first one now
    p.context.sandboxes = [{ name: 'p9m-aaaaaa', status: 'running', owner: 'ann@x' }]
    p.pending.delete('p9m-aaaaaa')
    p.context.renderRows()
    expect(p.seen.rows).toEqual(['p9m-(new)'])
  })
  it('one that fails while the dialog is open again does not touch what is being typed there', async () => {
    const p = page()
    const done = p.create('3')
    p.dialog.open = true
    p.fields.cpus.value = '2'
    p.posts[0]!.fail('No room')
    await done
    expect([p.fields.cpus.value, p.error.textContent]).toEqual(['2', 'An earlier create failed: No room'])
  })
})

describe('one being created in the list, until its name is known', () => {
  const at = Date.now()
  it('its row is there while the server does not list it, and not twice', () => {
    const pending = new Map([['p9m-(new)', at], ['p9m-shop', at]])
    expect(P.pendingRows([], pending)).toEqual(['p9m-(new)', 'p9m-shop'])
    expect(P.pendingRows([{ name: 'p9m-shop', status: 'creating' }], pending)).toEqual(['p9m-(new)'])
    expect(P.pendingRows([{ name: 'p9m-k3x9q2', status: 'creating', owner: 'ann@x' }, { name: 'p9m-old', status: 'running', owner: 'ann@x' }], pending, new Map([['p9m-(new)', new Set(['p9m-old'])]]), 'ann@x')).toEqual(['p9m-shop'])
  })
  const row = (name: string, status = 'running', owner = 'ann@x') => ({ name, status, owner })
  const asked = (...names: string[]) => new Map([['p9m-(new)', new Set(names)], ['p9m-(new 2)', new Set(names)]])
  const rows = (list: object[], pending: Map<string, number>, before: Map<string, Set<string>>) => P.pendingRows(list, pending, before, 'ann@x')
  it('listed once it was made, before the answer is here: one row, the list\'s', () => {
    const pending = new Map([['p9m-(new)', at]])
    expect(rows([row('p9m-old'), row('p9m-k3x9q2')], pending, asked('p9m-old'))).toEqual([])
    expect(rows([row('p9m-old')], pending, asked('p9m-old'))).toEqual(['p9m-(new)'])
  })
  it("another user's, being created, hides no row of one's own", () => {
    expect(rows([row('p9m-theirs', 'creating', 'bob@x')], new Map([['p9m-(new)', at]]), asked())).toEqual(['p9m-(new)'])
  })
  it('two at once: each listed one takes one row, and an answered one takes none of the other', () => {
    const pending = new Map([['p9m-(new)', at], ['p9m-(new 2)', at]]), before = asked()
    expect(rows([row('p9m-bbbbbb', 'creating')], pending, before)).toHaveLength(1)
    P.nowNamed(pending, 'p9m-(new 2)', 'p9m-bbbbbb', before)
    pending.delete('p9m-bbbbbb')
    expect(rows([row('p9m-bbbbbb')], pending, before)).toEqual(['p9m-(new)'])
  })
  it('asked for before the list was here: only one still being created takes its row', () => {
    const pending = new Map([['p9m-(new)', at]])
    expect(rows([row('p9m-old')], pending, new Map())).toEqual(['p9m-(new)'])
    expect(rows([row('p9m-k3x9q2', 'creating')], pending, new Map())).toEqual([])
  })
  it('its answer is here: its page is never "not in this list", whichever comes first, its page or its details', () => {
    const answered = () => { const pending = new Map([['p9m-(new)', at]]); P.nowNamed(pending, 'p9m-(new)', 'p9m-k3x9q2'); return pending }
    const listed = [{ name: 'p9m-k3x9q2', status: 'running' }]
    // Its page first: neither the list nor its details have it yet
    const first = answered()
    expect([...first]).toEqual([['p9m-k3x9q2', at]])
    expect([P.vanished('p9m-k3x9q2', [], first), P.pendingRows([], first)]).toEqual([false, ['p9m-k3x9q2']])
    // Its details first: it is in the list, and pending no more
    const second = answered()
    second.delete('p9m-k3x9q2')
    expect([P.vanished('p9m-k3x9q2', listed, second), P.pendingRows(listed, second)]).toEqual([false, []])
    // Neither brought it: then it is said
    expect(P.vanished('p9m-k3x9q2', [], second)).toBe(true)
  })
  it('each has a key of its own', () => {
    const pending = new Map<string, number>()
    const a = P.unnamedKey('p9m', pending); pending.set(a, at)
    const b = P.unnamedKey('p9m', pending)
    expect([a, b]).toEqual(['p9m-(new)', 'p9m-(new 2)'])
  })
})
