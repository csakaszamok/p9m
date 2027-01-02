import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { keysServer } from '../../../services/keys/server'
import type { KeptOf, WebAuth } from '../../../services/keys/store'
import { locationOf, webAddressOf, webTarget, webTokenProblem } from '../../../services/keys/webService'
import type { Api, WebOps, Which } from '../../../services/keys/wire'
import { KeyStore } from '../../helpers/keyStore'

const A: Which = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }
const SERVER = { host: 'api.example.com', port: 443 }, SECRET = 'web-secret-words'
const KEY: Omit<KeptOf<'web'>, 'kind'> = { server: SERVER, path: '/v1', auth: { as: 'bearer' }, token: SECRET }

it.each([
  ['https://api.example.com', 'api.example.com', 443, ''], ['https://API.example.com:8443/v1/', 'api.example.com', 8443, '/v1'], ['https://api.example.com/a/b-c', 'api.example.com', 443, '/a/b-c'],
])('%s is an address', (text, host, port, path) => expect(webAddressOf(text)).toEqual({ server: { host, port }, path }))
it.each(['http://api.example.com', 'https://203.0.113.7/v1', 'https://localhost', 'https://a@api.example.com', 'https://api.example.com/v1?key=x', 'https://api.example.com/v1#x', 'https://api.example.com/a/../b', 'https://api.example.com/a//b', 'https://api.example.com/%2e%2e', 'api.example.com', ''])('%s is none', text => expect(webAddressOf(text)).toHaveProperty('error'))

it.each([
  ['', '/v1'], ['/', '/v1/'], ['/users/1?a=b&c=%20', '/v1/users/1?a=b&c=%20'], ['?q=../x', '/v1?q=../x'], ['/projects/group%2Fname', '/v1/projects/group%2Fname'], ['/a.b/..c', '/v1/a.b/..c'],
])('%s is asked under the path its owner gave', (rest, path) => expect(webTarget('/v1', rest)).toEqual({ path }))
it.each(['/../admin', '/%2e%2e/admin', '/%252e%252e/admin', '/a%2f..%2f..%2fadmin', '/a/..;x/admin', '/..%5cadmin', '/a\\..\\b', '/.', '/a b', '/%zz', '/a%00', '/a#b', '/é'])('%s is not passed on', rest => expect(webTarget('/v1', rest)).toMatchObject({ status: 400 }))
it('without a path of its own the root is asked', () => expect(webTarget('', '')).toEqual({ path: '/' }))

const why = (token: string, auth: WebAuth = { as: 'bearer' }, host = 'api.example.com') => webTokenProblem({ host, port: 443 }, auth, token)
it('what is taken for a token, and what is not', () => {
  expect([why(SECRET), why('Token abc', { as: 'header', header: 'Authorization' }), why('jelszó 1', { as: 'basic', user: 'alice' }), why(['sk', 'ant', 'api03', 'x'].join('-'))]).toEqual([null, null, null, null])
  expect(why('a\r\nX: y')).toMatch(/line break/)
  expect(why('abc ')).toMatch(/space/)
  expect(why('x', { as: 'basic', user: 'a:b' })).toMatch(/colon/)
  for (const header of ['Host', 'Cookie', 'Content-Length', 'Transfer-Encoding', 'X-Forwarded-For', 'a b', '']) expect(why('x', { as: 'header', header }), header).toMatch(/not the name of a header/)
})
it('a Claude login, another p9m\'s token and a classic GitHub token are refused, in a header of any name too', () => {
  for (const kind of ['oat01', 'ort01', 'sid01']) expect(why(['Bearer sk', 'ant', kind, 'x'].join('-'), { as: 'header', header: 'Authorization' })).toMatch(/Claude login/)
  expect(why(['p9m', 'x'.repeat(43)].join('_'))).toMatch(/Another p9m server/)
  expect(why(`ghp_${'x'.repeat(36)}`, { as: 'bearer' }, 'api.github.com')).toMatch(/fine-grained/)
})
it.each([
  ['/v1/next?a=1', '/web/shop/next?a=1'], ['next', '/web/shop/next'], ['https://api.example.com/v1/x', '/web/shop/x'], ['https://api.example.com/v2/x', 'https://api.example.com/v2/x'], ['https://files.example.net/x', 'https://files.example.net/x'],
])('sent on to %s: %s', (to, out) => expect(locationOf(to, { kind: 'web', ...KEY }, 'shop', '/v1/here')).toBe(out))

const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!() })
const listen = async (s: http.Server) => {
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  closers.push(() => { s.closeAllConnections(); s.close() })
  return (s.address() as AddressInfo).port
}
async function setUp(o: { service?: http.RequestListener; who?: (a: WebOps['who']['in']) => unknown; ip?: string; key?: Partial<typeof KEY> } = {}) {
  const seen: Array<{ url?: string; method?: string; headers: http.IncomingHttpHeaders; body: string }> = [], asked: unknown[] = [], dialled: unknown[] = [], log: string[] = []
  const service = await listen(http.createServer((req, res) => {
    const s = { url: req.url, method: req.method, headers: req.headers, body: '' }
    seen.push(s)
    req.on('data', c => { s.body += c })
    if (o.service) return o.service(req, res)
    req.on('end', () => res.writeHead(201, { 'content-type': 'application/json', 'x-rate-limit': '9', 'set-cookie': 'a=b' }).end('{"ok":true}'))
  }))
  const store = new KeyStore()
  store.setWeb(A, 'shop', { ...KEY, ...o.key })
  const web = { call: async (_: string, a: never) => { asked.push(a); return o.who ? o.who(a) : { ...A, allowed: true } } } as unknown as Api<WebOps>
  const port = await listen(keysServer({
    store, web, lookup: async () => o.ip ?? '203.0.113.7', log: l => log.push(l),
    connect: opts => { dialled.push({ host: opts.host, port: opts.port, servername: opts.servername, rejectUnauthorized: opts.rejectUnauthorized }); return http.request({ ...opts, host: '127.0.0.1', port: service }) },
  }))
  const ask = async (url: string, init: RequestInit = {}) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { redirect: 'manual', ...init }); return { status: r.status, text: await r.text(), headers: r.headers } }
  return { store, seen, asked, dialled, log, ask, port }
}

describe('http://keys.p9m/web/<name>/…', () => {
  it('any call goes to the address that was judged, by its name, with the token; the answer comes back as it is', async () => {
    const t = await setUp()
    const r = await t.ask('/web/shop/orders?from=1', { method: 'PATCH', body: '{"a":1}', headers: { 'content-type': 'application/json', 'x-own': '1', authorization: 'Bearer placeholder', cookie: 'c=d', 'x-forwarded-for': '203.0.113.9' } })
    expect([r.status, r.text, r.headers.get('x-rate-limit'), r.headers.get('set-cookie')]).toEqual([201, '{"ok":true}', '9', null])
    expect(t.dialled).toEqual([{ host: '203.0.113.7', port: 443, servername: 'api.example.com', rejectUnauthorized: true }])
    expect(t.asked).toEqual([{ ip: '127.0.0.1', reach: null }, { ip: '127.0.0.1', reach: { ...SERVER, address: '203.0.113.7' } }])
    expect(t.seen[0]).toMatchObject({ method: 'PATCH', url: '/v1/orders?from=1', body: '{"a":1}', headers: { host: 'api.example.com', authorization: `Bearer ${SECRET}`, 'x-own': '1', 'content-type': 'application/json' } })
    expect([t.seen[0].headers.cookie, t.seen[0].headers['x-forwarded-for']]).toEqual([undefined, undefined])
    expect(t.log).toEqual(['p9m-a web shop (https://api.example.com) PATCH: 201'])
    expect(t.store.of(A)[0].last_used).not.toBe(null)
  })
  it.each<[string, WebAuth, string, string]>([
    ['a user and a password', { as: 'basic', user: 'alice' }, 'authorization', `Basic ${Buffer.from(`alice:${SECRET}`).toString('base64')}`], ['a header', { as: 'header', header: 'X-Api-Key' }, 'x-api-key', SECRET],
  ])('%s; what the sandbox sends in its place is not passed on', async (_, auth, header, value) => {
    const t = await setUp({ key: { auth } })
    await t.ask('/web/shop/', { headers: { [header]: 'mine' } })
    expect(t.seen[0].headers[header]).toBe(value)
  })
  it.each<[string, number, RegExp, Parameters<typeof setUp>[0]]>([
    ["an address that is no sandbox's", 403, /Only for a sandbox/, { who: () => null }], ['another sandbox', 404, /No web service/, { who: () => ({ ...A, name: 'p9m-b', allowed: true }) }],
    ['a later sandbox of its name', 404, /No web service/, { who: () => ({ ...A, created: '2027-01-02T00:00:00Z', allowed: true }) }], ['a firewall that refuses it', 403, /firewall/, { who: () => ({ ...A, allowed: false }) }],
    ['a private address', 403, /private/, { ip: '10.214.0.2' }], ['this very machine', 403, /private/, { ip: '127.0.0.1' }],
  ])('%s: refused, and the service hears nothing', async (_, status, text, o) => {
    const t = await setUp(o), r = await t.ask('/web/shop/x')
    expect([r.status, text.test(r.text), t.seen]).toEqual([status, true, []])
  })
  it('an answer that comes bit by bit is passed on so; taken away, it ends', async () => {
    let more: http.ServerResponse
    const t = await setUp({ service: (_, res) => { more = res; res.on('error', () => {}); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n') } })
    const r = await fetch(`http://127.0.0.1:${t.port}/web/shop/events`), reader = r.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 1\n\n')
    more!.write('data: 2\n\n')
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 2\n\n')
    t.store.removeKey(A, 'shop')
    await expect(reader.read()).rejects.toThrow()
  })
  it('it is sent on within the service: the way stays this one', async () => {
    const t = await setUp({ service: (_, res) => { res.writeHead(307, { location: 'https://api.example.com/v1/new' }).end() } })
    const r = await t.ask('/web/shop/old')
    expect([r.status, r.headers.get('location')]).toEqual([307, '/web/shop/new'])
  })
})

describe('http://keys.p9m/secret/<name>', () => {
  it('the ticked sandbox reads it, no other; the log has its name alone', async () => {
    let who: Which = A
    const t = await setUp({ who: () => ({ ...who, allowed: false }) })
    t.store.set('alice', null, 'db', [{ name: A.name, created: A.created }], { kind: 'plain', value: 'plain-secret-words\nand more' })
    expect(await t.ask('/secret/db')).toMatchObject({ status: 200, text: 'plain-secret-words\nand more' })
    expect((await t.ask('/secret/shop')).status).toBe(404)
    expect((await t.ask('/secret/db', { method: 'POST' })).status).toBe(405)
    expect(t.log).toEqual(['p9m-a secret db: given'])
    who = { ...A, name: 'p9m-b' }
    expect((await t.ask('/secret/db')).status).toBe(404)
  })
  it('the index names what is there, never a secret', async () => {
    const t = await setUp(), { text } = await t.ask('/')
    expect(text).toContain('http://keys.p9m/web/shop/ is https://api.example.com/v1/')
    expect(text).not.toContain('secret-words')
  })
})
