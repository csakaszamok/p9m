import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { SANDBOX_VIEW_BODY } from '../../services/ui/layout'

const P = createRequire(import.meta.url)('../../ui/panel.js')
/** The form as it opens */
const OPENED = { name: '', runtime: 'sysbox', template: 'empty', idle_timeout: '30m', deep_sleep_after: '7d', cpus: '', memory: '', ssh_keys: '' }
const BEGINS = { idle_timeout: '30m', deep_sleep_after: '7d' }

describe('what the New dialog asks for', () => {
  const body = (more = {}, inner = false) => P.newSandboxBody({ ...OPENED, ...more }, inner, BEGINS)
  it('an empty name is not sent: Purgatorium picks one', () => {
    expect(body()).toEqual({ create_inner_stack: false, runtime: 'sysbox', template: 'empty' })
    expect(body({ name: '  ' })).not.toHaveProperty('name')
  })
  it('a typed one is, and only what was changed of the rest', () => {
    expect(body({ name: 'shop', idle_timeout: '2h', cpus: '1', memory: '2g', ssh_keys: 'ssh-ed25519 A\r\n\n ssh-ed25519 B ' }, true))
      .toEqual({ name: 'shop', create_inner_stack: true, runtime: 'sysbox', template: 'empty', idle_timeout: '2h', cpus: '1', memory: '2g', ssh_keys: ['ssh-ed25519 A', 'ssh-ed25519 B'] })
  })
})

describe('the name that is sent', () => {
  const RUNTIMES = [{ name: 'sysbox', instant: true }, { name: 'kata' }]
  const sent = (more = {}, suggested = 'k3x9q2') => P.nameToSend({ ...OPENED, name: 'k3x9q2', ...more }, BEGINS, RUNTIMES, suggested)
  it('a suggested one that was left as it is: none where a ready sandbox could be given', () => {
    expect(sent()).toBe('')
  })
  it('a suggested one where a sandbox is made anyway: that name', () => {
    for (const other of [{ runtime: 'kata' }, { template: 'starter' }, { cpus: '1' }, { idle_timeout: '1h' }]) expect(sent(other), JSON.stringify(other)).toBe('k3x9q2')
  })
  it('a typed one is always the name', () => {
    expect(sent({ name: 'shop' })).toBe('shop')
    expect(sent({}, '')).toBe('k3x9q2')
  })
  it('an emptied field stays empty', () => {
    expect(sent({ name: ' ' })).toBe('')
  })
})

describe('its hint about the name', () => {
  const RUNTIMES = [{ name: 'sysbox', instant: true }, { name: 'kata' }]
  const hint = (more = {}, runtimes = RUNTIMES, suggested = '') => P.newNameHint({ ...OPENED, ...more }, BEGINS, runtimes, suggested)
  it('says that it is there at once only where a ready one could be given', () => {
    expect(hint()).toBe('optional: without one it is there at once')
    // Extra keys are no reason to make one
    expect(hint({ ssh_keys: 'ssh-ed25519 A' })).toBe('optional: without one it is there at once')
    expect(hint({}, [{ name: 'sysbox', instant: false }])).toBe('optional')
    // The list is not there yet
    expect(hint({}, [])).toBe('optional')
    for (const other of [{ runtime: 'kata' }, { template: 'starter' }, { cpus: '1' }, { memory: '1g' }, { idle_timeout: '1h' }, { deep_sleep_after: '1d' }]) expect(hint(other), JSON.stringify(other)).toBe('optional')
  })
  it('goes once a name is typed', () => {
    expect(hint({ name: 'shop' })).toBe('')
    expect(hint({ name: '  ' })).toBe('optional: without one it is there at once')
  })
  it('a suggested name, left as it is, gives way to a ready one; else it is the name', () => {
    expect(hint({ name: 'k3x9q2' }, RUNTIMES, 'k3x9q2')).toBe('leave it as it is for a sandbox that is ready at once, under another name')
    expect(hint({ name: 'k3x9q2', runtime: 'kata' }, RUNTIMES, 'k3x9q2')).toBe('a generated one, or type your own')
    expect(hint({ name: 'shop' }, RUNTIMES, 'k3x9q2')).toBe('')
  })
  it('the field may be left empty', () => {
    const input = /<input name="name"[^>]*>/.exec(SANDBOX_VIEW_BODY)![0]
    expect(input).toContain('placeholder="p9m picks a name"')
    expect(input).not.toMatch(/required|value=/)
  })
})

describe('one without a name in the list, until its name is known', () => {
  const at = Date.now()
  it('its row is there while the server does not list it, and not twice', () => {
    const pending = new Map([['p9m-(new)', at], ['p9m-shop', at]])
    expect(P.pendingRows([], pending)).toEqual(['p9m-(new)', 'p9m-shop'])
    expect(P.pendingRows([{ name: 'p9m-shop', status: 'creating' }], pending)).toEqual(['p9m-(new)'])
    expect(P.pendingRows([{ name: 'p9m-k3x9q2', status: 'creating' }, { name: 'p9m-old', status: 'running' }], pending)).toEqual(['p9m-shop'])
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
