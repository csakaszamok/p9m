import { expect, it, vi } from 'vitest'
import { inspect } from 'node:util'
import { KEYS_MAX, Store, type Kept } from '../../../services/keys/store'
import type { Vault } from '../../../services/keys/vault'

// Made up, and put together here so that no scan takes it for one
const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const list = (read: string[], write: string[] = []) => [...read.map(repo => ({ repo, write: false })), ...write.map(repo => ({ repo, write: true }))]
const A = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }, B = { ...A, name: 'p9m-b' }
const tick = (...w: Array<typeof A>) => w.map(({ name, created }) => ({ name, created }))
const github = (read: string[], write: string[] = [], token = TOKEN): Kept => ({ kind: 'github', token, repos: list(read, write) })
const web: Kept = { kind: 'web', server: { host: 'api.example.com', port: 443 }, path: '/v1', auth: { as: 'bearer' }, token: 'web-secret-words' }
const idOf = (r: { error: string } | { id: string }) => { if ('error' in r) throw new Error(r.error); return r.id }
const memory = (value: unknown = null) => { const v = { value: value as unknown, writes: 0, read: () => JSON.parse(JSON.stringify(v.value)), write: (x: unknown) => { v.writes++; v.value = JSON.parse(JSON.stringify(x)) } }; return v }

it('a key is used by the sandboxes ticked for it, and by no other', () => {
  const s = new Store()
  s.set('alice', null, 'shop', tick(A), web)
  expect([s.find(A, 'web', 'shop'), s.find(B, 'web', 'shop'), s.find(A, 'plain', 'shop'), s.find(A, 'web', 'other')]).toEqual([web, null, null, null])
  const id = s.list('alice')[0].id
  expect([s.tick(B, id, true), s.find(B, 'web', 'shop') !== null, s.tick(A, id, false), s.find(A, 'web', 'shop')]).toEqual([true, true, true, null])
})
it.each([['made anew under its name', { created: '2027-01-02T00:00:00Z' }], ['given to another owner', { owner: 'bob' }]])('a sandbox %s finds nothing', (_, other) => {
  const s = new Store()
  s.set('alice', null, 'gh', tick(A), github(['alice/shop']))
  s.set('alice', null, 'shop', tick(A), web)
  const w = { ...A, ...other }
  expect([s.find(w, 'web', 'shop'), s.githubAccess(w, 'alice/shop'), s.useGithub(w, 'alice/shop', false, () => {}).token, s.of(w)]).toEqual([null, null, null, []])
})
it("nobody changes, ticks, removes or sees another's", () => {
  const s = new Store(), id = idOf(s.set('alice', null, 'shop', [], web))
  expect(s.list('bob')).toEqual([])
  expect([s.set('bob', id, 'mine', [], null), s.tick({ ...A, owner: 'bob' }, id, true), s.remove('bob', id)]).toEqual([{ error: expect.stringMatching(/not here/) }, false, false])
  expect(s.list('alice')).toHaveLength(1)
})
it('a view never has the secret, nor does the store when it is printed', () => {
  const s = new Store(), at = new Date('2027-01-01T10:00:00Z')
  s.set('alice', null, 'shop', tick(A), web, at)
  s.set('alice', null, 'db', [], { kind: 'plain', value: 'plain-secret-words' }, at)
  expect(s.list('alice')).toEqual([
    { id: expect.any(String), name: 'db', kind: 'plain', since: at.toISOString(), last_used: null, uses: [] },
    { id: expect.any(String), name: 'shop', kind: 'web', address: 'https://api.example.com/v1', auth: { as: 'bearer' }, since: at.toISOString(), last_used: null, uses: tick(A) },
  ])
  expect(JSON.stringify([s, s.list('alice'), s.of(A)]) + inspect(s, { depth: 9, showHidden: true })).not.toContain('secret-words')
})
it('a name is there once for each user; the kind stays; what is missing is said', () => {
  const s = new Store(), id = idOf(s.set('alice', null, 'shop', [], web))
  expect(s.set('alice', null, 'shop', [], web)).toEqual({ error: expect.stringMatching(/already/) })
  expect(s.set('bob', null, 'shop', [], web)).toEqual({ id: expect.any(String) })
  expect(s.set('alice', id, 'shop', [], { kind: 'plain', value: 'x' })).toEqual({ error: expect.stringMatching(/kind/) })
  expect(s.set('alice', null, 'x', [], null)).toEqual({ error: expect.stringMatching(/missing/) })
})
it('a new name or other sandboxes leave the secret and its dates; another secret is new', () => {
  const s = new Store(), id = idOf(s.set('alice', null, 'shop', tick(A), web, new Date('2027-01-01T10:00:00Z')))
  s.use(A, s.find(A, 'web', 'shop')!, () => {}, new Date('2027-01-01T11:00:00Z'))!()
  s.set('alice', id, 'store', tick(B), null)
  expect(s.list('alice')[0]).toMatchObject({ id, name: 'store', since: '2027-01-01T10:00:00.000Z', last_used: '2027-01-01T11:00:00.000Z', uses: tick(B) })
  s.set('alice', id, 'store', tick(B), { ...web, token: 'another' } as Kept, new Date('2027-01-03T10:00:00Z'))
  expect(s.list('alice')[0]).toMatchObject({ since: '2027-01-03T10:00:00.000Z', last_used: null })
})
it('which repositories may be read and pushed to, over several keys: one that may write goes first', () => {
  const s = new Store(), other = TOKEN.replace('xxx', 'yyy')
  s.set('alice', null, 'one', tick(A), github(['alice/shop', 'alice/docs']))
  s.set('alice', null, 'two', tick(A), github([], ['alice/shop'], other))
  expect(['alice/shop', 'alice/docs', 'alice/x'].map(r => s.githubAccess(A, r))).toEqual(['write', 'read', null])
  const token = (repo: string, write: boolean) => s.useGithub(A, repo, write, () => {}).token
  expect([token('alice/shop', true), token('alice/shop', false), token('alice/docs', false), token('alice/docs', true), token('alice/x', false)]).toEqual([other, other, TOKEN, null, null])
})
it.each<[string, (s: Store, id: string) => void, number]>([
  ['removed', (s, id) => s.remove('alice', id), 1], ['taken from this sandbox', (s, id) => s.tick(A, id, false), 1], ['another secret', (s, id) => s.set('alice', id, 'shop', tick(A), { ...web, token: 'b' } as Kept), 1],
  ['its sandbox removed', s => s.forget('p9m-a'), 1], ['taken from another sandbox', (s, id) => s.tick(B, id, false), 0], ['only a new name', (s, id) => s.set('alice', id, 'new', tick(A), null), 0],
])('a request under way: %s', (_, change, ends) => {
  const s = new Store(), id = idOf(s.set('alice', null, 'shop', tick(A, B), web)), end = vi.fn()
  s.use(A, s.find(A, 'web', 'shop')!, end)
  change(s, id)
  expect(end).toHaveBeenCalledTimes(ends)
})
it('a push under way ends when its repository is for reading only now; reading goes on', () => {
  const s = new Store(), id = idOf(s.set('alice', null, 'gh', tick(A), github([], ['alice/shop']))), push = vi.fn(), read = vi.fn()
  s.useGithub(A, 'alice/shop', true, push)
  s.useGithub(A, 'alice/shop', false, read)
  s.set('alice', id, 'gh', tick(A), old => ({ ...old as Extract<Kept, { kind: 'github' }>, repos: list(['alice/shop']) }))
  expect([push.mock.calls.length, read.mock.calls.length]).toEqual([1, 0])
})
it('a removed sandbox loses its ticks; the keys stay', () => {
  const s = new Store()
  s.set('alice', null, 'shop', tick(A, B), web)
  expect([s.forget('p9m-a'), s.forget('p9m-a'), s.list('alice')[0].uses]).toEqual([true, false, tick(B)])
})
it('a later run has it all from the vault', () => {
  const v = memory()
  new Store(v).set('alice', null, 'shop', tick(A), web)
  expect(new Store(v).find(A, 'web', 'shop')).toEqual(web)
})
it('a vault that does not open, or is newer: nothing is here, nothing is taken, and it is not written', () => {
  const broken: Vault = { read: () => { throw new Error('does not open') }, write: vi.fn() }, newer = memory({ version: 2, keys: [] })
  for (const v of [broken, newer]) {
    const s = new Store(v)
    expect(s.problem).toMatch(/does not open|newer/)
    expect(() => s.set('alice', null, 'shop', [], web)).toThrow()
    s.flush()
  }
  expect([vi.mocked(broken.write).mock.calls.length, newer.writes]).toEqual([0, 0])
})
it('a disk that fails: what was to be given is not there, what was taken away is gone at once', () => {
  let full = false
  const v = memory(), s = new Store({ read: v.read, write: x => { if (full) throw new Error('ENOSPC'); v.write(x) } })
  const id = idOf(s.set('alice', null, 'shop', tick(A), web))
  full = true
  expect(() => s.set('alice', null, 'two', tick(A), web)).toThrow()
  expect(s.list('alice')).toHaveLength(1)
  expect(() => s.remove('alice', id)).toThrow()
  expect(s.find(A, 'web', 'shop')).toBe(null)
})
it('at most so many for a user', () => {
  const s = new Store()
  for (let i = 0; i < KEYS_MAX; i++) idOf(s.set('alice', null, `k${i}`, [], web))
  expect(s.set('alice', null, 'more', [], web)).toEqual({ error: expect.stringMatching(/At most/) })
  expect(s.set('bob', null, 'more', [], web)).toEqual({ id: expect.any(String) })
})
it('when it was last used is written within a minute, not at each request', () => {
  vi.useFakeTimers()
  try {
    const v = memory(), s = new Store(v)
    s.set('alice', null, 'shop', tick(A), web)
    for (let i = 0; i < 5; i++) s.use(A, s.find(A, 'web', 'shop')!, () => {})!()
    expect(v.writes).toBe(1)
    vi.advanceTimersByTime(61_000)
    expect([v.writes, new Store(v).list('alice')[0].last_used !== null]).toEqual([2, true])
  } finally { vi.useRealTimers() }
})
