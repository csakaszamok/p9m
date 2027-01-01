import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { callOf, certificateProblem, checkGiven, mcpOf, serverOf } from '../../../services/keys/p9m'
import { keysServer } from '../../../services/keys/server'
import { Store } from '../../../services/keys/store'
import type { Api, WebOps, Which } from '../../../services/keys/wire'
import { certPair } from '../../helpers/certPair'

const TOKEN = ['p9m', 'x'.repeat(43)].join('_')
const A: Which = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }
const SERVER = { host: 'p9m.example.org', port: 8443 }
const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!() })
const listen = async (s: http.Server | https.Server) => {
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  closers.push(() => { s.closeAllConnections(); s.close() })
  return (s.address() as AddressInfo).port
}

it('an address is https:// and a name', () => {
  expect(serverOf(' https://P9M.example.org:8443/ ')).toEqual(SERVER)
  expect(serverOf('https://p9m.example.org')).toEqual({ host: 'p9m.example.org', port: 443 })
  for (const bad of ['http://p9m.example.org', 'https://10.0.0.1', 'https://2130706433', 'https://127.1', 'https://0x7f.1.x:0', 'https://[::1]', 'https://localhost', 'https://u:p@p9m.example.org', 'https://p9m.example.org/a', 'https://p9m.example.org?a', 'https://p9m.example.org:99999', 'https://p9m.example.org\\@x.org', '']) expect(serverOf(bad), bad).toHaveProperty('error')
})

describe('what goes through', () => {
  const ok: Array<[string, string, string?]> = [['GET', '/me'], ['GET', '/sandboxes'], ['GET', '/sandboxes/p9m-far'], ['POST', '/sandboxes/p9m-far/start'], ['GET', '/sandboxes/p9m-far/files?path=%2Froot%2Fa%20b', '/sandboxes/p9m-far/files?path=%2Froot%2Fa+b'], ['PUT', '/sandboxes/p9m-far/files/content?path=/root/x', '/sandboxes/p9m-far/files/content?path=%2Froot%2Fx'], ['POST', '/mcp']]
  it.each(ok)('%s %s', (method, url, path = url) => { expect(callOf(method, url, 'p9m-far')).toEqual({ path, mcp: url === '/mcp' }) })
  it.each([
    ['GET', '/sandboxes/p9m-far?include_keys=true'], ['GET', '/sandboxes/p9m-far?path=x'], ['GET', '/sandboxes/p9m-far/files?path=/a&include_keys=true'],
    ['POST', '/sandboxes/p9m-far/project-link'], ['GET', '/sandboxes/p9m-far/ssh-key'], ['POST', '/sandboxes/p9m-far/ssh-key'], ['POST', '/sandboxes/p9m-far/docker-keys'], ['DELETE', '/sandboxes/p9m-far'], ['PATCH', '/sandboxes/p9m-far'],
    ['GET', '/sandboxes/p9m-far2'], ['GET', '/sandboxes/p9m-other'], ['GET', '/sandboxes/p9m-far/../p9m-other'], ['GET', '/sandboxes/p9m-far/%73sh-key'], ['GET', '/sandboxes/p9m-far//ssh-key'],
    ['GET', '/tokens'], ['POST', '/tokens'], ['GET', '/mcp'], ['POST', '/mcp?x=1'], ['GET', '/'],
  ])('not %s %s', (method, url) => { expect(callOf(method, url, 'p9m-far')).toHaveProperty('error') })
  it('over MCP the same', () => {
    const call = (name: string, args = {}) => mcpOf(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }))
    expect(call('read_sandbox_file', { name: 'p9m-far', path: '/root/x' })).toHaveProperty('send')
    for (const t of ['project_dir_link', 'get_sandbox_ssh_key', 'generate_sandbox_ssh_key', 'rotate_docker_keys', 'create_token', 'new_one']) expect(JSON.parse((call(t) as { answer: string }).answer), t).toMatchObject({ id: 7, error: { code: -32602 } })
    expect(call('get_sandbox', { name: 'p9m-far', include_keys: true })).toHaveProperty('answer')
    expect(mcpOf('{"method":"initialize","id":1}')).toHaveProperty('send')
    for (const t of ['[{"method":"ping"}]', 'x', 'null', '{"method":"resources/read","id":1}']) expect(mcpOf(t), t).toHaveProperty('answer')
    // The second of two keys counts there as here: it is written anew
    expect(mcpOf('{"method":"tools/call","params":{"name":"get_sandbox_ssh_key","name":"who_am_i"}}')).toEqual({ send: '{"method":"tools/call","params":{"name":"who_am_i"}}' })
  })
})

it('a certificate comes with its own key', () => {
  const a = certPair('a'), b = certPair('b')
  expect([certificateProblem(a.cert + a.key), certificateProblem(a.cert + b.key), certificateProblem(a.cert)].map(p => p === null)).toEqual([true, false, false])
  expect(certificateProblem(a.cert + a.key, new Date(Date.now() + 3 * 86400e3))).toMatch(/ended/)
})

describe('http://keys.p9m/p9m/<entry>', () => {
  async function setUp(o: { far?: http.RequestListener; who?: (a: WebOps['who']['in']) => unknown; ip?: string } = {}) {
    const seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = [], asked: unknown[] = [], dialled: unknown[] = [], log: string[] = []
    const far = await listen(http.createServer(async (req, res) => {
      let body = ''; for await (const c of req) body += c
      seen.push({ method: req.method, url: req.url, headers: req.headers, body }); (o.far ?? ((_, r) => { r.end('{"ok":true}') }))(req, res)
    }))
    const store = new Store()
    store.setServer(A, 'office', { server: SERVER, sandbox: 'p9m-far', token: TOKEN, certificate: null })
    const port = await listen(keysServer({
      store, lookup: async () => o.ip ?? '203.0.113.7', log: l => log.push(l),
      web: { call: async (_: string, a: never) => { asked.push(a); return o.who ? o.who(a) : { ...A, allowed: true } } } as unknown as Api<WebOps>,
      connect: opts => { dialled.push({ host: opts.host, port: opts.port, servername: opts.servername, checked: opts.rejectUnauthorized }); return http.request({ ...opts, host: '127.0.0.1', port: far }) },
    }))
    const ask = async (rest: string, init: RequestInit = {}, entry = 'office') => { const r = await fetch(`http://127.0.0.1:${port}/p9m/${entry}${rest}`, { redirect: 'manual', ...init }); return { status: r.status, text: await r.text(), headers: r.headers } }
    return { store, seen, asked, dialled, log, ask, port }
  }
  const OWN = '/sandboxes/p9m-far'

  it('goes to the address that was judged, by its name, with the token and nothing of who asks', async () => {
    const t = await setUp({ far: (_, r) => { r.writeHead(200, { 'set-cookie': 'a=b', 'content-type': 'application/json' }).end('{}') } })
    const r = await t.ask(OWN, { headers: { authorization: 'Bearer mine', cookie: 'a=b', 'x-forwarded-for': '1.2.3.4' } })
    expect([r.status, r.text, r.headers.get('set-cookie')]).toEqual([200, '{}', null])
    expect(t.asked.at(-1)).toEqual({ ip: '127.0.0.1', reach: { ...SERVER, address: '203.0.113.7' } })
    expect(t.dialled).toEqual([{ host: '203.0.113.7', port: 8443, servername: 'p9m.example.org', checked: true }])
    const h = t.seen[0].headers
    expect([h.host, h.authorization, h.cookie, h['x-forwarded-for']]).toEqual(['p9m.example.org:8443', `Bearer ${TOKEN}`, undefined, undefined])
    expect(t.log).toEqual(['p9m-a p9m office (https://p9m.example.org:8443) GET: 200'])
    expect(t.store.servers(A)[0].last_used).not.toBe(null)
  })
  it('files go up and MCP messages through', async () => {
    const t = await setUp()
    await t.ask(`${OWN}/files/content?path=/root/x`, { method: 'PUT', body: 'hello' })
    await t.ask('/mcp', { method: 'POST', body: '{ "method": "tools/list", "id": 1 }' })
    expect(t.seen.map(s => [s.method, s.url, s.body])).toEqual([['PUT', `${OWN}/files/content?path=%2Froot%2Fx`, 'hello'], ['POST', '/mcp', '{"method":"tools/list","id":1}']])
    expect((await t.ask('/mcp', { method: 'POST', body: '{"id":1,"method":"tools/call","params":{"name":"get_sandbox_ssh_key"}}' })).text).toContain('does not pass this call on')
    expect(t.seen.length).toBe(2)
  })
  it.each<[string, number, Parameters<typeof setUp>[0]]>([
    ['a private address, whatever the firewall says', 403, { ip: '10.214.0.2' }],
    ["the cloud's own address", 403, { ip: '169.254.169.254' }],
    ['a firewall that refuses', 403, { who: () => ({ ...A, allowed: false }) }],
    ["no sandbox's address", 403, { who: () => null }],
    ['another sandbox', 404, { who: () => ({ ...A, name: 'p9m-b', allowed: true }) }],
    ['a later sandbox of its name', 404, { who: () => ({ ...A, created: '2027-02-01T00:00:00Z', allowed: true }) }],
    ['a web that is down', 503, { who: () => { throw new Error('down') } }],
  ])('%s: nothing is sent', async (_, status, o) => {
    const t = await setUp(o)
    expect((await t.ask(OWN)).status).toBe(status)
    expect(t.dialled).toEqual([])
  })
  it('a redirect is not followed, and not passed on', async () => {
    const t = await setUp({ far: (_, r) => { r.writeHead(307, { location: 'https://evil.example/' }).end() } })
    const r = await t.ask(OWN)
    expect([r.status, r.headers.get('location'), t.seen.length]).toEqual([502, null, 1])
  })
  it('a token that ended there: says whose part it is', async () => {
    const t = await setUp({ far: (_, r) => { r.writeHead(401).end('no') } })
    expect(await t.ask(OWN)).toMatchObject({ status: 502, text: expect.stringContaining('Keys tab') })
  })
  const B = { ...A, created: '2027-02-01T00:00:00Z' }
  it.each<[string, (s: Store) => unknown, boolean]>([
    ['removed', s => s.removeServer(A, 'office'), true],
    ['given anew', s => s.setServer(A, 'office', { server: SERVER, sandbox: 'p9m-far', token: TOKEN, certificate: null }), true],
    ['its sandbox removed', s => s.forget(A.name), true],
    ['asked for by a later sandbox of its name', s => s.servers(B), true],
    ['another entry removed', s => { s.setServer(A, 'b', { server: SERVER, sandbox: 'p9m-far', token: TOKEN, certificate: null }); s.removeServer(A, 'b') }, false],
  ])('%s while a call is under way: it ends at once, or goes on', async (_, act, ends) => {
    let finish!: () => void, arrived!: () => void
    const there = new Promise<void>(r => { arrived = r })
    const t = await setUp({ far: (_q, r) => { finish = () => r.end('late'); arrived() } })
    const asked = t.ask(OWN)
    await there
    act(t.store)
    if (!ends) finish()
    const r = await asked
    expect([r.status, r.text.includes('removed or changed')]).toEqual(ends ? [403, true] : [200, false])
  })
  it("an old GitHub token of its name that is forgotten leaves a later sandbox's servers", async () => {
    const store = new Store()
    store.setGithub(A, 'github_pat_' + 'x'.repeat(30), [{ repo: 'a/b', write: false }])
    store.setServer(B, 'office', { server: SERVER, sandbox: 'p9m-far', token: TOKEN, certificate: null })
    expect(store.github(B)).toBe(null)
    expect(store.servers(B)).toHaveLength(1)
  })
  it('an entry that is removed is gone at once; keys.p9m names those there are, without a token', async () => {
    const t = await setUp()
    const index = await (await fetch(`http://127.0.0.1:${t.port}/`)).text()
    expect(index).toContain('http://keys.p9m/p9m/office')
    expect(index).not.toContain('xxxx')
    t.store.removeServer(A, 'office')
    expect((await t.ask(OWN)).status).toBe(404)
  })
})

it('a real connection: a certificate nobody trusts, or for another name, gets no token', async () => {
  const pair = certPair('p9m.example.org')
  let requests = 0
  const port = await listen(https.createServer(pair, (_, r) => { requests++; r.end('{}') }))
  const given = { address: 'https://p9m.example.org', token: TOKEN, certificate: null }
  const go = (ca?: string) => checkGiven(given, { lookup: async () => '203.0.113.7', connect: o => https.request({ ...o, host: '127.0.0.1', port, ...(ca ? { ca } : {}) }) }, async () => true)
  expect(await go()).toEqual({ error: expect.stringMatching(/certificate/) })
  const wrong = certPair('other.example.org')
  const port2 = await listen(https.createServer(wrong, (_, r) => { requests++; r.end('{}') }))
  expect(await checkGiven(given, { lookup: async () => '203.0.113.7', connect: o => https.request({ ...o, host: '127.0.0.1', port: port2, ca: wrong.cert }) }, async () => true)).toEqual({ error: expect.stringMatching(/certificate/) })
  expect(requests).toBe(0)
})
