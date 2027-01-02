import { afterEach, expect, it } from 'vitest'
import http from 'node:http'
import { keysOps } from '../../../services/keys/main'
import { askOps, serveOps } from '../../../services/keys/socket'
import { Store } from '../../../services/keys/store'
import { KEYS_SCHEMAS, type KeysOps } from '../../../services/keys/wire'
import { testSocket } from '../../helpers/testSocket'

const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const list = (read: string[], write: string[] = []) => [...read.map(repo => ({ repo, write: false })), ...write.map(repo => ({ repo, write: true }))]
const A = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }
const NO_WEB = { call: async () => { throw new Error('not asked') } } as never
const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!() })

async function setUp(ops = keysOps(new Store(), NO_WEB)) {
  const path = testSocket(), log: string[] = []
  const server = await serveOps<KeysOps>({ path, schemas: KEYS_SCHEMAS, ops, log: l => log.push(l) })
  closers.push(() => { server.closeAllConnections(); server.close() })
  return { path, log, keys: askOps<KeysOps>({ path, timeoutMs: 1000 }) }
}

const GH = { kind: 'github' as const, token: TOKEN, repos: list(['alice/shop']) }
const give = { owner: 'alice', id: null, name: 'shop', uses: [], given: GH }
it('gives, shows, ticks and removes a key; no answer has its secret', async () => {
  const { keys } = await setUp()
  expect(await keys.call('keys.list', { owner: 'alice' })).toEqual({ problem: null, keys: [] })
  expect(await keys.call('keys.set', { ...give, given: { ...GH, token: null } })).toEqual({ error: expect.stringMatching(/missing/) })
  const { id } = await keys.call('keys.set', give) as { id: string }
  expect(await keys.call('keys.use', { ...A, id, use: true })).toBe(true)
  const shown = await keys.call('keys.list', { owner: 'alice' })
  expect(shown.keys).toMatchObject([{ id, name: 'shop', repos: list(['alice/shop']), last_used: null, uses: [{ name: A.name, created: A.created }] }])
  expect(JSON.stringify(shown)).not.toContain('pat_')
  expect([await keys.call('keys.remove', { owner: 'alice', id }), (await keys.call('keys.list', { owner: 'alice' })).keys]).toEqual([true, []])
})
it('takes its calls and nothing else', async () => {
  const { path, keys } = await setUp()
  await expect(keys.call('keys.set', { ...give, given: { ...GH, token: 'classic' } })).rejects.toThrow('400')
  const raw = (method: string, url: string) => new Promise<number>(r => http.request({ socketPath: path, method, path: url }, res => { res.resume(); r(res.statusCode!) }).on('error', () => r(0)).end(method === 'POST' ? '{}' : undefined))
  expect([await raw('GET', '/v1/keys.list'), await raw('POST', '/v1/keys.secret'), await raw('POST', '/v1/constructor')]).toEqual([404, 404, 404])
})
it('the largest key that the page lets through arrives: a certificate with its lines, a password of 16 KB', async () => {
  const { keys } = await setUp({ ...keysOps(new Store(), NO_WEB), 'keys.set': ({ given }) => ({ id: String(given?.kind === 'p9m' ? given.certificate?.length : given?.kind === 'plain' ? given.value.length : 0) }) })
  const lines = 'x'.repeat(63).concat('\n').repeat(256)
  expect(await keys.call('keys.set', { ...give, given: { kind: 'plain', value: lines } })).toEqual({ id: '16384' })
  expect(await keys.call('keys.set', { ...give, given: { kind: 'p9m', address: 'https://p9m.example.org', token: ['p9m', 'x'.repeat(43)].join('_'), certificate: lines } })).toEqual({ id: '16384' })
})
it('an error says its kind in the log, never what was sent', async () => {
  const { keys, log } = await setUp({ ...keysOps(new Store(), NO_WEB), 'keys.set': ({ given }) => { throw new Error(`bad ${JSON.stringify(given)}`) } })
  await expect(keys.call('keys.set', give)).rejects.toThrow('500')
  expect(log).toEqual(['keys.set failed: Error'])
})
it('nobody there: an error, not a wait', async () => { await expect(askOps<KeysOps>({ path: testSocket() }).call('keys.list', { owner: 'alice' })).rejects.toThrow() })
