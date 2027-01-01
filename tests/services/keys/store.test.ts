import { expect, it } from 'vitest'
import { inspect } from 'node:util'
import { Store } from '../../../services/keys/store'
import { KEYS_SCHEMAS } from '../../../services/keys/wire'

// Made up, and put together here so that no scan takes it for one
const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const list = (read: string[], write: string[] = []) => [...read.map(repo => ({ repo, write: false })), ...write.map(repo => ({ repo, write: true }))]
const A = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }

it('gives the token for the listed repositories of that sandbox alone', () => {
  const s = new Store()
  expect(s.setGithub(A, TOKEN, list(['alice/shop']))).toBe(true)
  expect(s.githubToken(A, 'alice/shop')).toBe(TOKEN)
  expect([s.githubToken(A, 'alice/shop-two'), s.githubToken({ ...A, name: 'p9m-b' }, 'alice/shop')]).toEqual([null, null])
})
it.each([['made anew under its name', { created: '2027-01-02T00:00:00Z' }], ['given to another owner', { owner: 'bob' }]])('a sandbox %s finds nothing, and the entry is gone for good', (_, other) => {
  const s = new Store()
  s.setGithub(A, TOKEN, list(['alice/shop']))
  expect(s.githubToken({ ...A, ...other }, 'alice/shop')).toBe(null)
  expect(s.github(A)).toBe(null)
})
it('a view never has the token, nor does the store when it is printed', () => {
  const s = new Store()
  s.setGithub(A, TOKEN, list(['alice/shop']), new Date('2027-01-01T10:00:00Z'))
  expect(s.github(A)).toEqual({ repos: list(['alice/shop']), since: '2027-01-01T10:00:00.000Z', last_used: null })
  s.githubToken(A, 'alice/shop', new Date('2027-01-01T11:00:00Z'))
  expect(s.github(A)?.last_used).toBe('2027-01-01T11:00:00.000Z')
  expect(JSON.stringify(s) + inspect(s, { depth: 9, showHidden: true })).not.toContain('pat_')
})
it('other repositories for the token that is there; without one there is nothing to keep', () => {
  const s = new Store()
  expect(s.setGithub(A, null, list(['alice/shop']))).toBe(false)
  s.setGithub(A, TOKEN, list(['alice/shop']))
  expect(s.setGithub(A, null, list(['alice/other']))).toBe(true)
  expect([s.githubToken(A, 'alice/shop'), s.githubToken(A, 'alice/other')]).toEqual([null, TOKEN])
})
it('removed is removed; there is nothing to remove twice', () => {
  const s = new Store()
  s.setGithub(A, TOKEN, list(['alice/shop']))
  expect([s.removeGithub(A), s.removeGithub(A), s.githubToken(A, 'alice/shop')]).toEqual([true, false, null])
})
it('the socket takes a fine-grained token and repositories in their one form, nothing else', () => {
  const set = (token: unknown, repos: unknown) => KEYS_SCHEMAS['github.set']({ ...A, token, repos }, 'args').ok
  expect([set(TOKEN, list(['alice/shop'])), set(null, [])]).toEqual([true, true])
  expect([set(`ghp_${'x'.repeat(36)}`, []), set(`${TOKEN}\n`, []), set(`${TOKEN}\r\nX: y`, []), set('', []), set(TOKEN, list(['Alice/Shop'])), set(TOKEN, list(['alice'])), set(TOKEN, list(Array(51).fill('a/b'))), set(TOKEN, ['a/b']), set(TOKEN, [{ repo: 'a/b' }]), set(TOKEN, [{ repo: 'a/b', write: 'yes' }])]).toEqual(Array(10).fill(false))
})
it('which repositories may be pushed to', () => {
  const s = new Store()
  s.setGithub(A, TOKEN, list(['alice/shop'], ['alice/site']))
  expect(['alice/shop', 'alice/site', 'alice/x'].map(r => s.githubAccess(A, r))).toEqual(['read', 'write', null])
  expect(s.githubAccess({ ...A, owner: 'bob' }, 'alice/site')).toBe(null)
})
it('a removed sandbox is forgotten by its name, whoever it was', () => {
  const s = new Store()
  s.setGithub(A, TOKEN, list(['alice/shop']))
  s.setGithub({ ...A, name: 'p9m-b' }, TOKEN, list(['alice/shop']))
  expect([s.forget('p9m-a'), s.forget('p9m-a'), s.github(A)]).toEqual([true, false, null])
  expect(s.github({ ...A, name: 'p9m-b' })).not.toBe(null)
})
