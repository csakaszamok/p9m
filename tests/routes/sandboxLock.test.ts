import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'

const { root } = vi.hoisted(() => {
  const root = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/p9m-lock-routes-${process.pid}`.replace(/\\/g, '/')
  return { root }
})
vi.mock('../../services/sandboxPaths', async importOriginal => {
  const p = await import('path'), f = await import('fs')
  const dirOf = (n: string) => p.join(root, n)
  return {
    ...await importOriginal<Record<string, unknown>>(),
    sandboxParent: () => root,
    sandboxDir: (n: string) => f.existsSync(dirOf(n)) ? dirOf(n) : null,
    listSandboxDirs: () => f.readdirSync(root).map(name => ({ name, dir: dirOf(name), owner: 'alice@example.com' })),
  }
})
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('USER_HOST', 'off')

const box = { name: 'p9m-a', owner: 'alice@example.com', status: 'exited', tunnel_urls: [] }
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => { if (name !== 'p9m-a') throw new Error(`Sandbox not found: ${name}`); return box }),
    listSandboxes: vi.fn(async () => [box]),
    startSandbox: vi.fn(),
  },
}))
vi.mock('../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_alice' ? { owner: 'alice@example.com', sandbox: null }
    : t === 'p9m_scoped' ? { owner: 'alice@example.com', sandbox: 'p9m-a' }
      : t === 'p9m_creator' ? { owner: 'alice@example.com', sandbox: null, creator: ['p9m-a'] } : null),
}))
const watch = vi.hoisted(() => ({ look: vi.fn(async () => {}), settled: vi.fn(async () => {}) }))
// What the start left for later because it was locked (its egress gateway): tests/services/egress/migration.test.ts
const egress = vi.hoisted(() => ({ migrateEgressOf: vi.fn(async (_name: string) => false) }))
vi.mock('../../services/egress/migration', () => egress)
vi.mock('../../services/lockWatch', () => ({ lockWatch: watch }))

const { lockOf, lockView } = await import('../../services/lock')
const { setLock } = await import('../../services/lockWrite')
const { sandboxService } = await import('../../services/sandbox')
const { createSession } = await import('../../services/session')
const { SESSION_COOKIE } = await import('../../services/cookies')
const lock = (await import('../../routes/sandboxes/[name]/lock/POST')).default
const unlock = (await import('../../routes/sandboxes/[name]/lock/DELETE')).default
const page = (await import('../../routes/sandboxes/[name]/lock-page/GET')).default
const pageLock = (await import('../../routes/sandboxes/[name]/lock-page/POST')).default
const pageUnlock = (await import('../../routes/sandboxes/[name]/unlock-page/POST')).default

const ORIGIN = 'http://p9m.lvh.me'
const cookie = (sub: string, role: 'user' | 'admin' = 'user') => `${SESSION_COOKIE}=${createSession(sub, role)}`
const ADMIN = { cookie: cookie('admin', 'admin') }
const ALICE = { cookie: cookie('alice@example.com') }
const req = (method: string, p: string, headers: Record<string, string>, origin = ORIGIN) =>
  new Request(`${ORIGIN}${p}`, { method, headers: { host: 'p9m.lvh.me', ...(method === 'GET' ? {} : { origin }), ...headers } })
const api = (method: string, headers: Record<string, string>, name = 'p9m-a') => (method === 'POST' ? lock : unlock)(req(method, `/sandboxes/${name}/lock`, headers))
const flush = () => new Promise(r => setTimeout(r, 0))

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'p9m-a'), { recursive: true })
  vi.clearAllMocks()
  watch.look.mockImplementation(async () => {}); watch.settled.mockImplementation(async () => {})
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('POST and DELETE /sandboxes/:name/lock', () => {
  it('the admin, signed in, locks and unlocks', async () => {
    const res = await api('POST', ADMIN)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'p9m-a', locked: { role: 'admin', by: 'admin', at: expect.any(String) } })
    expect(lockOf('p9m-a')).toMatchObject({ by: 'admin', role: 'admin' })
    expect((await api('DELETE', ADMIN)).status).toBe(200)
    expect(lockOf('p9m-a')).toBeNull()
  })
  it('no token may: personal, scoped, creator, ADMIN_TOKEN', async () => {
    setLock('p9m-a', 'alice@example.com', 'user')
    for (const t of ['p9m_alice', 'p9m_scoped', 'p9m_creator', 'admin-secret']) {
      for (const m of ['POST', 'DELETE']) expect((await api(m, { authorization: `Bearer ${t}` })).status, `${m} ${t}`).toBe(403)
    }
    expect(lockOf('p9m-a')?.role).toBe('user')
  })
  it('signed out 401; from another site 403; no such sandbox 404', async () => {
    expect((await api('POST', {})).status).toBe(401)
    expect((await lock(req('POST', '/sandboxes/p9m-a/lock', ADMIN, 'https://evil.example'))).status).toBe(403)
    expect((await api('POST', ADMIN, 'p9m-none')).status).toBe(404)
    expect((await api('DELETE', ADMIN, 'p9m-none')).status).toBe(404)
    expect(lockOf('p9m-a')).toBeNull()
  })
  it("the admin lifts an owner's lock", async () => {
    setLock('p9m-a', 'alice@example.com', 'user')
    expect((await api('DELETE', ADMIN)).status).toBe(200)
    expect(lockOf('p9m-a')).toBeNull()
  })
  it('locking asks the watch for a look, and does not wait for the take-down', async () => {
    watch.look.mockImplementation(() => new Promise(() => {}))
    expect((await api('POST', ADMIN)).status).toBe(200)
    expect(watch.look).toHaveBeenCalledWith('p9m-a')
  })
  it('unlocking waits until a take-down under way has ended, and starts nothing', async () => {
    setLock('p9m-a', 'admin', 'admin')
    let go!: () => void
    watch.settled.mockImplementationOnce(() => new Promise<void>(r => { go = r }))
    let done = false
    const res = api('DELETE', ADMIN).then(r => { done = true; return r })
    await vi.waitFor(() => expect(watch.settled).toHaveBeenCalledWith('p9m-a'))
    await flush()
    expect(done).toBe(false)
    go()
    expect((await res).status).toBe(200)
    expect(sandboxService.startSandbox).not.toHaveBeenCalled()
  })
  it('unlocking moves it behind its egress gateway, as the start would have, in the background', async () => {
    setLock('p9m-a', 'admin', 'admin')
    egress.migrateEgressOf.mockClear()
    egress.migrateEgressOf.mockImplementationOnce(() => new Promise(() => {}))
    expect((await api('DELETE', ADMIN)).status).toBe(200)
    await vi.waitFor(() => expect(egress.migrateEgressOf).toHaveBeenCalledWith('p9m-a'))
    expect(lockOf('p9m-a')).toBeNull()
  })
  it('unlocking one that is not locked: 200, nothing changes', async () => {
    expect((await api('DELETE', ADMIN)).status).toBe(200)
  })
})

describe("the owner's page", () => {
  const get = (headers: Record<string, string>, name = 'p9m-a') => page(req('GET', `/sandboxes/${name}/lock-page`, headers))
  const post = (h: typeof pageLock, headers: Record<string, string>, origin = ORIGIN) => h(req('POST', `/sandboxes/p9m-a/${h === pageLock ? 'lock-page' : 'unlock-page'}`, headers, origin))

  it('signed out: to the sign-in', async () => {
    const res = await get({})
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/login')
  })
  it('signing in leads back to it', async () => {
    const { nextAfterSignIn } = await import('../../services/appAccess/start')
    const next = (await get({})).headers.get('set-cookie')!.split(';')[0]
    expect(nextAfterSignIn(req('GET', '/', { cookie: next }))).toBe('/sandboxes/p9m-a/lock-page')
  })
  it('the owner locks and unlocks', async () => {
    expect(await (await get(ALICE)).text()).toContain('action="/sandboxes/p9m-a/lock-page"')
    const locked = await post(pageLock, ALICE)
    expect(locked.status).toBe(200)
    expect(await locked.text()).toContain('action="/sandboxes/p9m-a/unlock-page"')
    expect(lockOf('p9m-a')).toMatchObject({ by: 'alice@example.com', role: 'user' })
    expect(watch.look).toHaveBeenCalledWith('p9m-a')
    expect((await post(pageUnlock, ALICE)).status).toBe(200)
    expect(watch.settled).toHaveBeenCalledWith('p9m-a')
    expect(lockOf('p9m-a')).toBeNull()
  })
  it("an admin's lock: the owner sees it, without the admin's name, and cannot lift or replace it", async () => {
    setLock('p9m-a', 'boss@example.com', 'admin')
    const html = await (await get(ALICE)).text()
    expect(html).toContain('Locked by an admin')
    expect(html).not.toContain('boss@example.com')
    expect(html).not.toContain('<form')
    expect((await post(pageUnlock, ALICE)).status).toBe(403)
    expect((await post(pageLock, ALICE)).status).toBe(423)
    expect(lockOf('p9m-a')).toMatchObject({ by: 'boss@example.com', role: 'admin' })
  })
  it('someone else, a token, another site: no', async () => {
    const bob = { cookie: cookie('bob@example.com') }
    expect((await get(bob)).status).toBe(403)
    expect((await post(pageLock, bob)).status).toBe(403)
    expect((await post(pageLock, { authorization: 'Bearer p9m_alice' })).status).toBe(303)
    expect((await post(pageLock, ALICE, 'https://evil.example')).status).toBe(403)
    expect(lockOf('p9m-a')).toBeNull()
    setLock('p9m-a', 'alice@example.com', 'user')
    expect((await post(pageUnlock, bob)).status).toBe(403)
    expect((await post(pageUnlock, ALICE, 'https://evil.example')).status).toBe(403)
    expect(lockOf('p9m-a')).not.toBeNull()
  })
})

describe('what the lists say of a lock', () => {
  const user = { sub: 'alice@example.com', role: 'user' as const, via: 'token' as const }
  const admin = { sub: 'admin', role: 'admin' as const, via: 'session' as const }
  it("who locked it and when; an admin's name only to an admin", () => {
    expect(lockView('p9m-a', user)).toBeUndefined()
    setLock('p9m-a', 'alice@example.com', 'user')
    expect(lockView('p9m-a', user)).toEqual({ role: 'user', by: 'alice@example.com', at: expect.any(String) })
    setLock('p9m-a', 'boss@example.com', 'admin')
    expect(lockView('p9m-a', user)).toEqual({ role: 'admin', at: expect.any(String) })
    expect(lockView('p9m-a', admin)).toEqual({ role: 'admin', by: 'boss@example.com', at: expect.any(String) })
  })
  it('the list has it', async () => {
    const list = (await import('../../routes/sandboxes/GET')).default
    const rows = async () => await (await list(req('GET', '/sandboxes', ADMIN))).json()
    expect((await rows())[0]).not.toHaveProperty('locked')
    setLock('p9m-a', 'alice@example.com', 'user')
    expect((await rows())[0].locked).toMatchObject({ role: 'user', by: 'alice@example.com' })
  })
})
