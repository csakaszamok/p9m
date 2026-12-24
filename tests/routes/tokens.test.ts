import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.mock('../../services/quota', () => ({ quotaStatus: vi.fn(async () => ({ quota: 3, sandbox_count: 1 })), serverLimit: () => null, serverUsed: async () => 0, runningStatus: async () => ({ max_running: 1, running: 0 }) }))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
const FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ldr-routes-')), 'access-tokens.json')
vi.stubEnv('ACCESS_TOKENS_FILE', FILE)
// The sandboxes' folders, for the claude-code keys a revoke takes out
const SANDBOXES = path.join(path.dirname(FILE), 'sb')
vi.stubEnv('SANDBOXES_DIR', SANDBOXES)
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => {
      const owners: Record<string, string> = { 'p9m-shop': 'alice@example.com', 'p9m-bobs': 'bob@example.com', 'p9m-admins': 'admin' }
      if (!owners[name]) throw new Error(`Sandbox not found: ${name}`)
      return { name, owner: owners[name] }
    }),
    listSandboxStates: vi.fn(async () => [])
  }
}))

const { createSession } = await import('../../services/session')
const { createToken, addCreatedSandbox, forgetSandbox, resolveToken } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const { getPrincipal } = await import('../../services/principal')
const { canAccess } = await import('../../services/access')
const deleteSelf = (await import('../../routes/tokens/self/DELETE')).default
const me = (await import('../../routes/me/GET')).default
const listT = (await import('../../routes/tokens/GET')).default
const createT = (await import('../../routes/tokens/POST')).default
const deleteT = (await import('../../routes/tokens/[id]/DELETE')).default
const { addClaudeCodeKey } = await import('../../services/sandboxKeys')
const { setExecutorForTests, systemCaller } = await import('../../services/executor')

// The admin with its sign-in; a user with a token named cli (a user's sign-in reaches no API)
const cli = new Map<string, string>()
const as = (sub: string, role: 'user' | 'admin' = 'user'): Record<string, string> => role === 'admin'
  ? { cookie: `p9m_session=${createSession(sub, role)}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', 'content-type': 'application/json' }
  : { authorization: `Bearer ${cli.get(sub) ?? cli.set(sub, createToken(sub, 'cli', '30d').token).get(sub)}`, host: 'p9m.lvh.me', 'content-type': 'application/json' }
const names = (rows: Array<{ name: string }>) => rows.map(t => t.name).sort()
const r = (p: string, method: string, headers: Record<string, string>, body?: unknown) =>
  new Request(`http://p9m.lvh.me${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })

describe('token API', () => {
  beforeEach(() => { fs.rmSync(FILE, { force: true }); cli.clear() })

  it('reports who is calling', async () => {
    expect(await (await me(r('/me', 'GET', as('alice@example.com')))).json()).toMatchObject({ sub: 'alice@example.com', role: 'user', via: 'token', quota: 3, sandbox_count: 1 })
    expect(await (await me(r('/me', 'GET', as('admin', 'admin')))).json()).toMatchObject({ sub: 'admin', role: 'admin', via: 'session' })
    expect((await me(r('/me', 'GET', {}))).status).toBe(401)
    // Headless: a user's sign-in is not a way into the API
    expect((await me(r('/me', 'GET', { cookie: `p9m_session=${createSession('alice@example.com', 'user')}` }))).status).toBe(401)
  })

  it('creates a token once, lists it without the secret, and the token authenticates as its owner', async () => {
    const res = await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'laptop', expires_in: '30d' }))
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created.token).toMatch(/^p9m_/)
    const listed = await (await listT(r('/tokens', 'GET', as('alice@example.com')))).json()
    expect(names(listed)).toEqual(['cli', 'laptop'])
    expect(listed).toContainEqual(expect.objectContaining({ id: created.id, name: 'laptop', owner: 'alice@example.com' }))
    expect(JSON.stringify(listed)).not.toContain(created.token)
    const who = await (await me(r('/me', 'GET', { authorization: `Bearer ${created.token}` }))).json()
    expect(who).toMatchObject({ sub: 'alice@example.com', role: 'user', via: 'token', quota: 3, sandbox_count: 1 })
  })

  it('mints a token limited to one of the caller’s own sandboxes', async () => {
    const res = await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'shop agent', sandbox: 'p9m-shop' }))
    expect(res.status).toBe(201)
    const created = await res.json()
    expect(created.sandbox).toBe('p9m-shop')
    const who = await (await me(r('/me', 'GET', { authorization: `Bearer ${created.token}` }))).json()
    expect(who).toMatchObject({ sub: 'alice@example.com', role: 'user', via: 'token', sandbox: 'p9m-shop' })
    const listed = await (await listT(r('/tokens', 'GET', as('alice@example.com')))).json()
    expect(listed.find((t: { name: string }) => t.name === 'shop agent').sandbox).toBe('p9m-shop')
  })

  it('refuses a sandbox that is not the caller’s own, the admin included', async () => {
    expect((await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'x', sandbox: 'p9m-bobs' }))).status).toBe(404)
    expect((await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'x', sandbox: 'p9m-nope' }))).status).toBe(404)
    expect((await createT(r('/tokens', 'POST', as('admin', 'admin'), { name: 'x', sandbox: 'p9m-shop' }))).status).toBe(404)
    expect((await createT(r('/tokens', 'POST', as('admin', 'admin'), { name: 'x', sandbox: 'p9m-admins' }))).status).toBe(201)
    expect((await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'x', sandbox: 42 }))).status).toBe(400)
  })

  it('a scoped token cannot mint, list or revoke tokens', async () => {
    const { token } = await (await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'shop', sandbox: 'p9m-shop' }))).json()
    const bearer = { authorization: `Bearer ${token}`, 'content-type': 'application/json', host: 'p9m.lvh.me' }
    expect((await createT(r('/tokens', 'POST', bearer, { name: 'wider' }))).status).toBe(403)
    expect((await listT(r('/tokens', 'GET', bearer))).status).toBe(403)
    expect((await deleteT(r('/tokens/whatever', 'DELETE', bearer))).status).toBe(403)
  })

  it('validates input', async () => {
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(81) }, { name: 'ok', expires_in: '7d' }]) {
      expect((await createT(r('/tokens', 'POST', as('alice@example.com'), body))).status).toBe(400)
    }
  })

  it('users see and revoke only their own tokens; the admin sees and revokes all', async () => {
    const a = await (await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'a' }))).json()
    await createT(r('/tokens', 'POST', as('bob@example.com'), { name: 'b' }))
    expect(names(await (await listT(r('/tokens', 'GET', as('bob@example.com')))).json())).toEqual(['b', 'cli'])
    expect(names(await (await listT(r('/tokens', 'GET', as('admin', 'admin')))).json())).toEqual(['a', 'b', 'cli', 'cli'])
    expect((await deleteT(r(`/tokens/${a.id}`, 'DELETE', as('bob@example.com')))).status).toBe(404)
    expect((await deleteT(r(`/tokens/${a.id}`, 'DELETE', as('admin', 'admin')))).status).toBe(200)
    expect((await me(r('/me', 'GET', { authorization: `Bearer ${a.token}` }))).status).toBe(401)
  })

  it('a token revokes itself; a sign-in or the admin token has none to revoke', async () => {
    const { token } = await (await createT(r('/tokens', 'POST', as('alice@example.com'), { name: 'mine' }))).json()
    const res = await deleteSelf(r('/tokens/self', 'DELETE', { authorization: `Bearer ${token}`, host: 'p9m.lvh.me' }))
    expect(res.status).toBe(200)
    expect(resolveToken(token)).toBeNull()
    for (const headers of [as('admin', 'admin'), { authorization: 'Bearer admin-secret', host: 'p9m.lvh.me' }]) {
      const bad = await deleteSelf(r('/tokens/self', 'DELETE', headers))
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({ error: 'only an access token can revoke itself' })
    }
  })

  it('a creator token revokes itself too', async () => {
    const { token } = createCreatorToken('alice@example.com')
    expect((await deleteSelf(r('/tokens/self', 'DELETE', { authorization: `Bearer ${token}`, host: 'p9m.lvh.me' }))).status).toBe(200)
    expect(resolveToken(token)).toBeNull()
  })

  it('revoking a desktop token, itself or by id: its key goes from its sandboxes\' claude-code containers at once', async () => {
    const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
    const key = (fill: number) => `ssh-ed25519 ${Buffer.concat([u32(11), Buffer.from('ssh-ed25519'), u32(32), Buffer.alloc(32, fill)]).toString('base64')}`
    const users = path.join(SANDBOXES, 'alice@example.com')
    fs.rmSync(SANDBOXES, { recursive: true, force: true })
    fs.mkdirSync(path.join(users, 'p9m-shop'), { recursive: true })
    const keys = () => fs.readFileSync(path.join(users, 'p9m-shop', 'inner', 'claude-code', 'authorized_keys'), 'utf8').split('\n').filter(Boolean)
    const one = createCreatorToken('alice@example.com', new Date(), ['p9m-shop'])
    const two = createCreatorToken('alice@example.com', new Date(), ['p9m-shop'])
    const three = createCreatorToken('alice@example.com', new Date(), ['p9m-shop'])
    await addClaudeCodeKey(systemCaller('access'), 'p9m-shop', one.info.id, key(1))
    await addClaudeCodeKey(systemCaller('access'), 'p9m-shop', two.info.id, key(2))
    await addClaudeCodeKey(systemCaller('access'), 'p9m-shop', three.info.id, key(3))
    expect(keys()).toEqual([key(1), key(2), key(3)])
    expect((await deleteSelf(r('/tokens/self', 'DELETE', { authorization: `Bearer ${two.token}`, host: 'p9m.lvh.me' }))).status).toBe(200)
    expect(keys()).toEqual([key(1), key(3)])
    expect((await deleteT(r(`/tokens/${three.info.id}`, 'DELETE', as('alice@example.com')))).status).toBe(200)
    expect(keys()).toEqual([key(1)])
    // Another user's revoke of it: refused, its key stays
    expect((await deleteT(r(`/tokens/${one.info.id}`, 'DELETE', as('bob@example.com')))).status).toBe(404)
    expect(keys()).toEqual([key(1)])
  })

  it('a sandbox whose claude-code container still has the revoked key is named in the answer, by id and by itself', async () => {
    fs.mkdirSync(path.join(SANDBOXES, 'alice@example.com', 'p9m-shop', 'inner', 'claude-code'), { recursive: true })
    const one = createCreatorToken('alice@example.com', new Date(), ['p9m-shop']), two = createCreatorToken('alice@example.com', new Date(), ['p9m-shop'])
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    setExecutorForTests({ call: async () => { throw new Error('the executor is away') } } as never)
    try {
      const byId = await deleteT(r(`/tokens/${one.info.id}`, 'DELETE', as('alice@example.com')))
      expect([byId.status, await byId.json()]).toEqual([200, { revoked: one.info.id, not_updated: ['p9m-shop'] }])
      const self = await deleteSelf(r('/tokens/self', 'DELETE', { authorization: `Bearer ${two.token}`, host: 'p9m.lvh.me' }))
      expect([self.status, await self.json()]).toEqual([200, { revoked: two.info.id, not_updated: ['p9m-shop'] }])
    } finally { setExecutorForTests(null); errors.mockRestore() }
  })

  it('a forgotten sandbox is not reached again by a new one of the same name', () => {
    const { token, info } = createCreatorToken('alice@example.com')
    const p = () => getPrincipal(new Request('http://p9m.lvh.me/me', { headers: { authorization: `Bearer ${token}` } }))!
    addCreatedSandbox(info.id, 'p9m-x')
    expect(canAccess(p(), 'alice@example.com', 'p9m-x')).toBe(true)
    forgetSandbox('p9m-x')
    expect(canAccess(p(), 'alice@example.com', 'p9m-x')).toBe(false)
  })
})
