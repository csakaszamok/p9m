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

it('sets, shows and removes an entry; no answer has the token', async () => {
  const { keys } = await setUp()
  expect(await keys.call('github.get', A)).toBe(null)
  expect(await keys.call('github.set', { ...A, token: null, repos: list(['alice/shop']) })).toBe(false)
  expect(await keys.call('github.set', { ...A, token: TOKEN, repos: list(['alice/shop']) })).toBe(true)
  const shown = await keys.call('github.get', A)
  expect(shown).toMatchObject({ repos: list(['alice/shop']), last_used: null })
  expect(JSON.stringify(shown)).not.toContain('pat_')
  expect([await keys.call('github.remove', A), await keys.call('github.get', A)]).toEqual([true, null])
})
it('takes its calls and nothing else', async () => {
  const { path, keys } = await setUp()
  await expect(keys.call('github.set', { ...A, token: 'classic', repos: [] })).rejects.toThrow('400')
  const raw = (method: string, url: string) => new Promise<number>(r => http.request({ socketPath: path, method, path: url }, res => { res.resume(); r(res.statusCode!) }).on('error', () => r(0)).end(method === 'POST' ? '{}' : undefined))
  expect([await raw('GET', '/v1/github.get'), await raw('POST', '/v1/github.token'), await raw('POST', '/v1/constructor')]).toEqual([404, 404, 404])
})
it('an error says its kind in the log, never what was sent', async () => {
  const { keys, log } = await setUp({ ...keysOps(new Store(), NO_WEB), 'github.set': ({ token }) => { throw new Error(`bad ${token}`) } })
  await expect(keys.call('github.set', { ...A, token: TOKEN, repos: [] })).rejects.toThrow('500')
  expect(log).toEqual(['github.set failed: Error'])
})
it('nobody there: an error, not a wait', async () => { await expect(askOps<KeysOps>({ path: testSocket() }).call('github.get', A)).rejects.toThrow() })
