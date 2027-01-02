import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-keys-routes-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('USER_HOST', 'off')
// A user's browser session reaches the API in the console, in its Simple view too
vi.stubEnv('USER_CONSOLE', 'true')
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@example.com')
const owners: Record<string, string> = { 'p9m-a': 'alice@example.com', 'p9m-b': 'bob@example.com', 'p9m-boss': 'boss@example.com' }
vi.mock('../../services/sandbox', () => ({ sandboxService: {
  sandboxMeta: async (_: unknown, name: string) => { if (!owners[name]) throw new Error(`Sandbox not found: ${name}`); return { name, owner: owners[name] } },
} }))
vi.mock('../../services/tokens', () => ({ resolveToken: (t: string) => t === 'p9m_alice' ? { id: 't1', owner: 'alice@example.com', sandbox: null } : t === 'p9m_scoped' ? { id: 't2', owner: 'alice@example.com', sandbox: 'p9m-a' } : null }))
const gw = vi.hoisted(() => ({ on: true }))
vi.mock('../../services/egress/gateways', async orig => ({ ...await orig<Record<string, unknown>>(), egressActive: () => gw.on, gatewayOf: () => '10.214.1.0' }))
const fw = vi.hoisted(() => ({ allow: true }))
vi.mock('../../services/egress/settings', async orig => ({ ...await orig<Record<string, unknown>>(), policyOf: () => ({ mode: fw.allow ? 'monitor' : 'block', privateOpen: fw.allow, entries: [], base: [], never: [], hostRanges: [] }) }))
const { events } = vi.hoisted(() => ({ events: [] as Array<{ action: string; outcome: string; detail?: Record<string, unknown> }> }))
vi.mock('../../services/audit/index', async orig => ({ ...await orig<Record<string, unknown>>(), recordEvent: (e: never) => { events.push(e) } }))

const { createSession } = await import('../../services/session')
const { SESSION_COOKIE } = await import('../../services/cookies')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { keysOps } = await import('../../services/keys/main')
const { Store } = await import('../../services/keys/store')
const { setKeys, webAnswers } = await import('../../services/keys/web')
const R = {
  list: (await import('../../routes/keys/GET')).default, add: (await import('../../routes/keys/POST')).default,
  change: (await import('../../routes/keys/[id]/PUT')).default, remove: (await import('../../routes/keys/[id]/DELETE')).default,
  tab: (await import('../../routes/sandboxes/[name]/keys/GET')).default, use: (await import('../../routes/sandboxes/[name]/keys/[id]/PUT')).default,
}
const METHOD = { list: 'GET', add: 'POST', change: 'PUT', remove: 'DELETE', tab: 'GET', use: 'PUT' } as const

// Made up, and put together here so that no scan takes them for real ones
const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_'), P9M = ['p9m', 'x'.repeat(43)].join('_')
const ORIGIN = 'http://p9m.lvh.me'
const cookie = (sub: string, role: 'user' | 'admin' = 'user') => ({ cookie: `${SESSION_COOKIE}=${createSession(sub, role)}` })
const ALICE = cookie('alice@example.com'), BOB = cookie('bob@example.com'), BOSS = cookie('boss@example.com', 'admin')
const call = async (what: keyof typeof R, headers: Record<string, string>, o: { id?: string; body?: unknown; name?: string; origin?: string } = {}) => {
  const method = METHOD[what], at = what === 'tab' || what === 'use' ? `/sandboxes/${o.name ?? 'p9m-a'}/keys` : '/keys'
  const r = await R[what](new Request(`${ORIGIN}${at}${o.id ? `/${o.id}` : ''}`, {
    method, headers: { host: 'p9m.lvh.me', ...(method === 'GET' ? {} : { origin: o.origin ?? ORIGIN }), ...headers }, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  }))
  const text = await r.text()
  // Whatever the answer: no secret is in it
  expect(text).not.toMatch(/pat_x|xxxx|secret-words/)
  return { status: r.status, body: JSON.parse(text) }
}
// The other server: what it says of a token
let me: unknown, tokensSeen: unknown[] = [], other = 0, ip = '203.0.113.7'
const ways = { lookup: async () => ip, connect: ((o: { headers: Record<string, string> }) => { tokensSeen.push(o.headers.authorization); return http.request({ ...o, host: '127.0.0.1', port: other }) }) as never }
const otherServer = http.createServer((_, res) => { res.end(JSON.stringify(me)) })
await new Promise<void>(r => otherServer.listen(0, '127.0.0.1', r))
other = (otherServer.address() as AddressInfo).port
afterAll(() => { otherServer.close() })
let store: InstanceType<typeof Store>
const A = { name: 'p9m-a', owner: 'alice@example.com', created: '2027-01-01T00:00:00Z' }
beforeEach(() => {
  for (const [name, owner] of Object.entries(owners)) {
    const dir = path.join(root, 'sandboxes', owner, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${owner}\n      p9m.created_at: "${A.created}"\n`)
  }
  forgetSandboxDir()
  me = null; tokensSeen = []; ip = '203.0.113.7'; fw.allow = true
  serve(store = new Store())
  gw.on = true
  events.length = 0
})
function serve(s: InstanceType<typeof Store>) {
  const ops = keysOps(s, { call: async (op: string, a: never) => (webAnswers as never as Record<string, (a: never) => unknown>)[op](a) } as never, ways) as unknown as Record<string, (a: unknown) => unknown>
  setKeys({ call: async (op: string, args: unknown) => ops[op](args) } as never)
}
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const gh = { name: 'gh', sandboxes: ['p9m-a'], kind: 'github', token: TOKEN, repos: ['Alice/Shop', 'alice/site.git'] }
const shop = { name: 'shop', sandboxes: ['p9m-a'], kind: 'web', address: 'https://api.example.com/v1', token: 'web-secret-words' }
const office = { name: 'office', sandboxes: ['p9m-a'], kind: 'p9m', address: 'https://p9m.example.org', token: P9M }
const NO_ID = '00000000-0000-4000-8000-000000000000'
const add = async (body: unknown, who = ALICE) => { const r = await call('add', who, { body }); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body.keys.find((k: { name: string }) => k.name === (body as { name: string }).name) }

it('a user gives a key, sees it, changes it, unticks it and deletes it', async () => {
  expect((await call('list', ALICE)).body).toEqual({ available: 'yes', keys: [] })
  const { id } = await add(shop)
  expect((await call('list', ALICE)).body.keys).toMatchObject([{ id, name: 'shop', kind: 'web', address: 'https://api.example.com/v1', auth: { as: 'bearer' }, sandboxes: ['p9m-a'], last_used: null }])
  expect(store.find(A, 'web', 'shop')?.token).toBe('web-secret-words')
  expect((await call('change', ALICE, { id, body: { name: 'store', sandboxes: ['p9m-a'] } })).body.keys).toMatchObject([{ id, name: 'store' }])
  expect(store.find(A, 'web', 'store')?.token).toBe('web-secret-words')
  expect((await call('use', ALICE, { id, body: { use: false } })).body.keys).toMatchObject([{ id, use: false }])
  expect(store.find(A, 'web', 'store')).toBe(null)
  expect((await call('remove', ALICE, { id })).body.keys).toEqual([])
  expect((await call('remove', ALICE, { id })).status).toBe(404)
})
it('each kind', async () => {
  me = { sub: 'alice', role: 'user', via: 'token', sandbox: 'p9m-far' }
  await add(gh); await add(office); await add({ name: 'db', sandboxes: [], kind: 'plain', value: 'plain-secret-words' })
  await add({ ...shop, name: 'basic', auth: { as: 'basic', user: 'alice' } }); await add({ ...shop, name: 'head', auth: { as: 'header', header: 'X-Api-Key' } })
  expect((await call('list', ALICE)).body.keys.map((k: Record<string, unknown>) => [k.name, k.kind, k.repos ?? k.auth ?? k.sandbox])).toEqual([
    ['basic', 'web', { as: 'basic', user: 'alice' }], ['db', 'plain', undefined], ['gh', 'github', [{ repo: 'alice/shop', write: false }, { repo: 'alice/site', write: false }]], ['head', 'web', { as: 'header', header: 'X-Api-Key' }], ['office', 'p9m', 'p9m-far'],
  ])
  expect(tokensSeen).toEqual([`Bearer ${P9M}`])
})
it("no token may, ADMIN_TOKEN and the sandbox's own included; nobody from another site or without a session", async () => {
  const { id } = await add(shop)
  for (const t of ['admin-secret', 'p9m_alice', 'p9m_scoped']) for (const what of Object.keys(R) as Array<keyof typeof R>) expect((await call(what, { authorization: `Bearer ${t}` }, { id: ['list', 'add', 'tab'].includes(what) ? undefined : id, ...(METHOD[what] === 'GET' ? {} : { body: shop }) })).status, `${t} ${what}`).toBe(403)
  for (const what of ['add', 'change', 'remove', 'use'] as const) expect((await call(what, ALICE, { id: what === 'add' ? undefined : id, body: { ...shop, use: true }, origin: 'https://evil.example' })).status, what).toBe(403)
  expect((await call('list', {})).status).toBe(401)
})
it("another's keys and sandboxes are as missing ones", async () => {
  const { id } = await add(shop)
  expect((await call('list', BOB)).body.keys).toEqual([])
  expect([(await call('change', BOB, { id, body: { name: 'x', sandboxes: [] } })).status, (await call('remove', BOB, { id })).status, (await call('tab', BOB)).status, (await call('use', BOB, { id, body: { use: true } })).status, (await call('use', BOB, { id, name: 'p9m-b', body: { use: true } })).status]).toEqual([404, 404, 404, 404, 404])
  for (const name of ['p9m-b', 'p9m-none', '../p9m-a', '']) expect((await call('add', ALICE, { body: { ...shop, name: 'two', sandboxes: [name] } })).status, name).toBe(400)
  expect(store.list('alice@example.com')).toHaveLength(1)
})
it('an admin sees what another\'s sandbox may use, takes it away, and gives it nothing', async () => {
  const { id } = await add(shop)
  await add({ ...shop, name: 'hidden', sandboxes: [] })
  expect((await call('tab', BOSS)).body).toMatchObject({ may: { set: false, remove: true }, keys: [{ name: 'shop', use: true }] })
  expect((await call('tab', ALICE)).body.keys.map((k: { name: string; use: boolean }) => [k.name, k.use])).toEqual([['hidden', false], ['shop', true]])
  expect((await call('remove', BOSS, { id })).status).toBe(404)
  expect((await call('use', BOSS, { id, body: { use: false } })).body.keys).toEqual([])
  expect((await call('use', BOSS, { id, body: { use: true } })).status).toBe(403)
  expect((await call('list', ALICE)).body.keys).toHaveLength(2)
})
it('GitHub: reading is the default; another list keeps the token', async () => {
  const k = await add({ ...gh, repos: ['a/one', { repo: 'a/two' }, { repo: 'A/Three', write: true }] })
  expect(k.repos).toEqual([{ repo: 'a/one', write: false }, { repo: 'a/two', write: false }, { repo: 'a/three', write: true }])
  expect((await call('change', ALICE, { id: k.id, body: { name: 'gh', sandboxes: ['p9m-a'], kind: 'github', repos: ['a/other'] } })).status).toBe(200)
  expect([store.useGithub(A, 'a/one', false, () => {}).token, store.useGithub(A, 'a/other', false, () => {}).token]).toEqual([null, TOKEN])
})
it.each<[string, object, number, RegExp]>([
  ['a classic token', { ...gh, token: `ghp_${'x'.repeat(36)}` }, 400, /fine-grained/], ['no GitHub token', { ...gh, token: undefined }, 400, /github_pat_/], ['no repository', { ...gh, repos: [] }, 400, /at least one/],
  ['the token among the repositories', { ...gh, repos: ['a/b', TOKEN] }, 400, /Number 2/], ['one for both reading and writing', { ...gh, repos: ['a/b', { repo: 'A/b', write: true }] }, 400, /twice/],
  ['too many', { ...gh, repos: Array.from({ length: 51 }, (_, i) => `a/b${i}`) }, 400, /At most 50/],
  ['no name', { ...shop, name: 'My key' }, 400, /a-z/], ['no kind', { ...shop, kind: 'ftp' }, 400, /kind is/], ['plain http', { ...shop, address: 'http://api.example.com' }, 400, /https/], ['no token', { ...shop, token: '' }, 400, /missing/],
  ['a user name with a colon', { ...shop, auth: { as: 'basic', user: 'a:b' } }, 400, /colon/], ['an unknown way', { ...shop, auth: { as: 'query' } }, 400, /auth is/], ['a Claude login', { ...shop, token: ['sk', 'ant', 'oat01', 'x'].join('-') }, 400, /Claude login/],
  ['the admin token of a p9m', { ...office, token: 'admin-secret' }, 400, /p9m_/], ['a p9m server by number', { ...office, address: 'https://203.0.113.7' }, 400, /name of the server/], ['no certificate', { ...office, certificate: 'hello' }, 400, /\.pem/],
  ['a p9m server for no sandbox', { ...office, sandboxes: [] }, 422, /Tick at least one/],
])('%s: refused, with words, and nothing is kept', async (_, body, status, text) => {
  const r = await call('add', ALICE, { body })
  expect([r.status, r.body.error]).toEqual([status, expect.stringMatching(text)])
  expect([store.list('alice@example.com'), tokensSeen]).toEqual([[], []])
})
it('a name that is taken, an id that is none', async () => {
  await add(shop)
  expect(await call('add', ALICE, { body: shop })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/already/) } })
  for (const id of [NO_ID, 'x']) expect((await call('change', ALICE, { id, body: { name: 'y', sandboxes: [] } })).status).toBe(404)
})
it('the audit log has who, what for and for whom, never a secret', async () => {
  const { id } = await add(gh)
  await call('add', ALICE, { body: { ...shop, token: '' } }); await call('add', ALICE, { body: shop }); await call('change', ALICE, { id, body: { name: 'gh', sandboxes: [] } })
  await call('use', ALICE, { id, body: { use: true } }); await call('remove', ALICE, { id })
  expect(events.map(e => [e.action, e.outcome, e.detail])).toEqual([
    ['keys.add', 'ok', { key: 'gh', kind: 'github', sandboxes: '1: p9m-a', repositories: '2: alice/shop, alice/site', write: '0', new_secret: true }],
    ['keys.add', 'failed', undefined], ['keys.add', 'ok', { key: 'shop', kind: 'web', sandboxes: '1: p9m-a', address: 'https://api.example.com/v1', new_secret: true }],
    ['keys.change', 'ok', { key: 'gh', sandboxes: '0', new_secret: false }], ['keys.use', 'ok', { key: 'gh', use: true }], ['keys.remove', 'ok', { key: 'gh' }],
  ])
  expect(JSON.stringify(events)).not.toMatch(/pat_|secret-words/)
})
it('no gateway, no p9m-keys, or a vault that does not open: the page says so', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  gw.on = false
  expect([(await call('tab', ALICE)).body.available, (await call('list', ALICE)).body.available]).toEqual(['gateway', 'yes'])
  gw.on = true
  serve(new Store(null, 'does not open'))
  expect([(await call('tab', ALICE)).body.available, (await call('list', ALICE)).body.available]).toEqual(['locked', 'locked'])
  expect(await call('add', ALICE, { body: shop })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/do not open/) } })
  setKeys({ call: async () => { throw new Error('connect ENOENT') } } as never)
  expect([(await call('tab', ALICE)).body.available, (await call('list', ALICE)).body.available, (await call('add', ALICE, { body: shop })).status]).toEqual(['service', 'service', 503])
  quiet.mockRestore()
})
describe('another p9m server', () => {
  it('a token that opens more than one sandbox is refused, and nothing is kept', async () => {
    for (const more of [{ sub: 'alice', role: 'admin', via: 'token' }, { sub: 'alice', via: 'token', creator: true }, { sub: 'alice', via: 'token', sandbox: '../x' }]) {
      me = more
      expect(await call('add', ALICE, { body: office })).toMatchObject({ status: 422, body: { error: expect.stringMatching(/not limited to one sandbox/) } })
    }
    expect(store.list('alice@example.com')).toEqual([])
  })
  it.each([['the firewall refuses', '203.0.113.7', false, /firewall/], ['a private address', '10.214.0.2', true, /private/], ['this very machine', '127.0.0.1', true, /private/]])('%s: the token is sent nowhere', async (_, address, allow, why) => {
    ip = address; fw.allow = allow
    expect(await call('add', ALICE, { body: office })).toMatchObject({ status: 422, body: { error: expect.stringMatching(why) } })
    expect(tokensSeen).toEqual([])
  })
})
