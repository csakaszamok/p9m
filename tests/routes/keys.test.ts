import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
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
const { events } = vi.hoisted(() => ({ events: [] as Array<{ action: string; outcome: string; detail?: Record<string, unknown> }> }))
vi.mock('../../services/audit/index', async orig => ({ ...await orig<Record<string, unknown>>(), recordEvent: (e: never) => { events.push(e) } }))

const { createSession } = await import('../../services/session')
const { SESSION_COOKIE } = await import('../../services/cookies')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { keysOps } = await import('../../services/keys/main')
const { Store } = await import('../../services/keys/store')
const { setKeys } = await import('../../services/keys/web')
const get = (await import('../../routes/sandboxes/[name]/keys/GET')).default
const put = (await import('../../routes/sandboxes/[name]/keys/github/PUT')).default
const del = (await import('../../routes/sandboxes/[name]/keys/github/DELETE')).default

const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const ORIGIN = 'http://p9m.lvh.me'
const cookie = (sub: string, role: 'user' | 'admin' = 'user') => ({ cookie: `${SESSION_COOKIE}=${createSession(sub, role)}` })
const ALICE = cookie('alice@example.com'), BOB = cookie('bob@example.com'), BOSS = cookie('boss@example.com', 'admin')
const call = async (method: 'GET' | 'PUT' | 'DELETE', headers: Record<string, string>, body?: unknown, name = 'p9m-a', origin = ORIGIN) => {
  const h = { GET: get, PUT: put, DELETE: del }[method]
  const r = await h(new Request(`${ORIGIN}/sandboxes/${name}/keys${method === 'GET' ? '' : '/github'}`, {
    method, headers: { host: 'p9m.lvh.me', ...(method === 'GET' ? {} : { origin }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  const text = await r.text()
  // Whatever the answer: the token is not in it
  expect(text).not.toContain('pat_x')
  return { status: r.status, body: JSON.parse(text) }
}
let store: InstanceType<typeof Store>
const A = { name: 'p9m-a', owner: 'alice@example.com', created: '2027-01-01T00:00:00Z' }
beforeEach(() => {
  for (const [name, owner] of Object.entries(owners)) {
    const dir = path.join(root, 'sandboxes', owner, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: ${owner}\n      p9m.created_at: "${A.created}"\n`)
  }
  forgetSandboxDir()
  store = new Store()
  const ops = keysOps(store) as unknown as Record<string, (a: unknown) => unknown>
  setKeys({ call: async (op: string, args: unknown) => ops[op](args) } as never)
  gw.on = true
  events.length = 0
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const good = { token: TOKEN, repos: ['Alice/Shop', 'alice/site.git'] }

it('the owner gives one, sees what it is for, changes the repositories and takes it away', async () => {
  expect(await call('GET', ALICE)).toEqual({ status: 200, body: { available: 'yes', github: null, may: { set: true, remove: true } } })
  expect((await call('PUT', ALICE, good)).body.github).toMatchObject({ repos: [{ repo: 'alice/shop', write: false }, { repo: 'alice/site', write: false }], last_used: null })
  expect(store.githubToken(A, 'alice/shop')).toBe(TOKEN)
  expect((await call('PUT', ALICE, { repos: ['alice/other'] })).status).toBe(200)
  expect([store.githubToken(A, 'alice/shop'), store.githubToken(A, 'alice/other')]).toEqual([null, TOKEN])
  expect((await call('DELETE', ALICE)).body.github).toBe(null)
  expect(store.githubToken(A, 'alice/other')).toBe(null)
})
it('no token may, ADMIN_TOKEN and the sandbox\'s own included; nobody from another site', async () => {
  for (const t of ['admin-secret', 'p9m_alice', 'p9m_scoped']) for (const m of ['GET', 'PUT', 'DELETE'] as const) expect((await call(m, { authorization: `Bearer ${t}` }, m === 'PUT' ? good : undefined)).status, `${m} ${t}`).toBe(403)
  expect((await call('PUT', ALICE, good, 'p9m-a', 'https://evil.example')).status).toBe(403)
  expect((await call('GET', {})).status).toBe(401)
  expect(store.github(A)).toBe(null)
})
it("another's sandbox is as a missing one; the admin gives it none, but may take one away", async () => {
  expect([(await call('GET', BOB)).status, (await call('PUT', BOB, good)).status, (await call('DELETE', BOB)).status]).toEqual([404, 404, 404])
  expect((await call('PUT', BOSS, good)).status).toBe(403)
  await call('PUT', ALICE, good)
  expect((await call('GET', BOSS)).body.may).toEqual({ set: false, remove: true })
  expect((await call('PUT', BOSS, { repos: ['boss/own'] })).status).toBe(403)
  expect((await call('DELETE', BOSS)).status).toBe(200)
  expect(store.github(A)).toBe(null)
  expect((await call('PUT', BOSS, good, 'p9m-boss')).status).toBe(200)
})
it('reading is the default, writing is chosen for each repository', async () => {
  const r = await call('PUT', ALICE, { token: TOKEN, repos: ['a/one', { repo: 'a/two' }, { repo: 'A/Three', write: true }, { repo: 'a/three', write: true }] })
  expect(r.body.github.repos).toEqual([{ repo: 'a/one', write: false }, { repo: 'a/two', write: false }, { repo: 'a/three', write: true }])
  expect(['a/one', 'a/two', 'a/three'].map(x => store.githubAccess(A, x))).toEqual(['read', 'read', 'write'])
  expect(events[0].detail).toEqual({ repositories: '3: a/one, a/two, a/three', write: '1: a/three', new_token: true })
})
it.each([
  ['a classic token', { token: `ghp_${'x'.repeat(36)}`, repos: ['a/b'] }, 400, /fine-grained/], ['something else', { token: 'hello', repos: ['a/b'] }, 400, /github_pat_/],
  ['an empty token', { token: '', repos: ['a/b'] }, 400, /github_pat_/], ['no repository', { token: TOKEN, repos: [] }, 400, /at least one/],
  ['the token among the repositories', { token: TOKEN, repos: ['a/b', TOKEN] }, 400, /Number 2/], ['one for both reading and writing', { token: TOKEN, repos: ['a/b', { repo: 'A/b', write: true }] }, 400, /a\/b is listed twice/], ['a choice that is none', { token: TOKEN, repos: [{ repo: 'a/b', write: 'yes' }] }, 400, /Number 1/],
  ['too many', { token: TOKEN, repos: Array.from({ length: 51 }, (_, i) => `a/b${i}`) }, 400, /At most 50/],
  ['repositories without a token, and none kept', { repos: ['a/b'] }, 409, /again/],
])('%s: refused, with words', async (_, body, status, text) => {
  const r = await call('PUT', ALICE, body)
  expect([r.status, text.test(r.body.error)]).toEqual([status, true])
  expect(store.github(A)).toBe(null)
})
it('the audit log has who and which repositories, never the token', async () => {
  await call('PUT', ALICE, good); await call('PUT', ALICE, { token: 'ghp_x', repos: ['a/b'] }); await call('DELETE', ALICE); await call('GET', ALICE)
  expect(events.map(e => [e.action, e.detail])).toMatchObject([['keys.github.set', { repositories: '2: alice/shop, alice/site', write: '0', new_token: true }], ['keys.github.set', undefined], ['keys.github.remove', undefined]])
  expect(JSON.stringify(events)).not.toMatch(/pat_|ghp_/)
})
it('no gateway, or no p9m-keys: the page says so', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  gw.on = false
  expect((await call('GET', ALICE)).body.available).toBe('gateway')
  gw.on = true
  setKeys({ call: async () => { throw new Error('connect ENOENT') } } as never)
  expect((await call('GET', ALICE)).body.available).toBe('service')
  expect((await call('PUT', ALICE, good)).status).toBe(503)
  quiet.mockRestore()
})
