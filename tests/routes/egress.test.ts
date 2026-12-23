import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import path from 'path'

const { root } = vi.hoisted(() => {
  const root = `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/p9m-egress-routes-${process.pid}`.replace(/\\/g, '/')
  return { root }
})
vi.stubEnv('SANDBOXES_DIR', `${root}/sandboxes`)
vi.stubEnv('EGRESS_SETTINGS_FILE', `${root}/data/egress.json`)
vi.stubEnv('EGRESS_SEEN_DIR', `${root}/data/egress`)
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('USER_HOST', 'off')
// A user's browser session reaches the API in the console (the Outgoing tab)
vi.stubEnv('USER_CONSOLE', 'true')
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@example.com')
vi.stubEnv('HOST_ADDRESSES', '203.0.113.7')

// This machine's own networks would be on the never list (Purgatorium's own): none here
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, default: { ...real, networkInterfaces: () => ({}) }, networkInterfaces: () => ({}) }
})
const boxes = vi.hoisted(() => ({
  'p9m-a': { name: 'p9m-a', owner: 'alice@example.com', runtime: 'sysbox', status: 'running', tunnel_urls: [] },
  'p9m-b': { name: 'p9m-b', owner: 'bob@example.com', runtime: 'sysbox', status: 'running', tunnel_urls: [] },
  'p9m-c': { name: 'p9m-c', owner: 'alice@example.com', runtime: 'mine', status: 'running', tunnel_urls: [] },
} as Record<string, { name: string; owner: string; runtime: string; status: string; tunnel_urls: string[] }>))
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => { const b = boxes[name]; if (!b) throw new Error(`Sandbox not found: ${name}`); return b }),
    listSandboxes: vi.fn(async (_caller: unknown, f: (s: { name: string; owner: string }) => boolean) => Object.values(boxes).filter(f)),
  },
}))
vi.mock('../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_alice' ? { id: 't1', owner: 'alice@example.com', sandbox: null }
    : t === 'p9m_scoped' ? { id: 't2', owner: 'alice@example.com', sandbox: 'p9m-a' }
      : t === 'p9m_creator' ? { id: 't3', owner: 'alice@example.com', sandbox: null, creator: ['p9m-a'] } : null),
}))
const gw = vi.hoisted(() => ({ applyMode: vi.fn(async (_name: string) => {}), gatewayOf: vi.fn((name: string): string | null => name === 'p9m-c' ? null : '10.214.1.0') }))
vi.mock('../../services/egress/gateways', async orig => ({
  ...await orig<Record<string, unknown>>(),
  gatewayOf: gw.gatewayOf,
  egressActive: () => true,
}))
vi.mock('../../services/executor/egressFiles', async orig => ({ ...await orig<Record<string, unknown>>(), applyMode: gw.applyMode }))
vi.mock('../../services/runtimeLoader', async orig => ({
  ...await orig<Record<string, unknown>>(),
  loadRuntime: (name: string) => {
    if (name === 'sysbox') return { name, egress: { network: 'macvlan' } }
    if (name === 'mine') return { name }
    throw new Error(`Runtime not found: ${name}`)
  },
}))
// What the gateway dropped: read from it by services/egress/dropped.ts (tests/services/egress/dropped.test.ts)
const drop = vi.hoisted(() => ({ droppedOf: vi.fn(async (_name: string): Promise<unknown[] | null> => null) }))
vi.mock('../../services/egress/dropped', () => drop)
// No gateway: what it does to the containers is tests/services/egress/migration.test.ts's
const mig = vi.hoisted(() => ({ setGateway: vi.fn(async (_name: string, _on: boolean) => {}) }))
vi.mock('../../services/egress/migration', () => ({ setGateway: mig.setGateway }))
// Ping's set in the gateway: tests/services/egress/ping.test.ts
const pg = vi.hoisted(() => ({ pingChanged: vi.fn(async (_name: string) => {}), pingLookup: vi.fn(), pingSyncAll: vi.fn(async () => {}), pingSettingsChanged: vi.fn(async () => {}) }))
vi.mock('../../services/egress/ping', () => pg)
const events = vi.hoisted(() => [] as Array<{ action: string; outcome: string; detail?: Record<string, unknown>; target?: { name: string } }>)
vi.mock('../../services/audit/index', async orig => ({
  ...await orig<Record<string, unknown>>(),
  recordEvent: vi.fn(async (e: (typeof events)[number]) => { events.push(e); return null }),
  recordUnauthenticated: vi.fn((e: (typeof events)[number]) => { events.push(e) }),
}))

const { stateOf } = await import('../../services/egress/state')
const { writeState } = await import('../../services/executor/egressFiles')
const { settings, writeSettings, BASE_LIST, _resetSettingsForTests } = await import('../../services/egress/settings')
const seen = await import('../../services/egress/seen')
const { decide } = await import('../../services/egress/decide')
const { policyOf } = await import('../../services/egress/settings')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { createSession } = await import('../../services/session')
const { SESSION_COOKIE } = await import('../../services/cookies')
const view = (await import('../../routes/sandboxes/[name]/egress/GET')).default
const patch = (await import('../../routes/sandboxes/[name]/egress/PATCH')).default
const addEntries = (await import('../../routes/sandboxes/[name]/egress/entries/POST')).default
const removeEntry = (await import('../../routes/sandboxes/[name]/egress/entries/DELETE')).default
const refuse = (await import('../../routes/sandboxes/[name]/egress/refuse/POST')).default
const unrefuse = (await import('../../routes/sandboxes/[name]/egress/refuse/DELETE')).default
const requests = (await import('../../routes/sandboxes/[name]/egress/requests/POST')).default
const getSettings = (await import('../../routes/egress/settings/GET')).default
const putSettings = (await import('../../routes/egress/settings/PUT')).default
const waiting = (await import('../../routes/egress/waiting/GET')).default
const { SETTINGS_UNAVAILABLE } = await import('../../services/egress/actions')

const ORIGIN = 'http://p9m.lvh.me'
const cookie = (sub: string, role: 'user' | 'admin' = 'user') => ({ cookie: `${SESSION_COOKIE}=${createSession(sub, role)}` })
const ADMIN = cookie('boss@example.com', 'admin')
const ALICE = cookie('alice@example.com')
const BOB = cookie('bob@example.com')
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })
const TOKENS = ['admin-secret', 'p9m_alice', 'p9m_scoped', 'p9m_creator']
type Handler = (req: Request) => Response | Promise<Response>
const call = (h: Handler, method: string, p: string, headers: Record<string, string>, body?: unknown, origin = ORIGIN) =>
  Promise.resolve(h(new Request(`${ORIGIN}${p}`, {
    method,
    headers: { host: 'p9m.lvh.me', ...(method === 'GET' ? {} : { origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })))
const json = async (r: Response | Promise<Response>) => (await r).json()

const sbxDir = (owner: string, name: string) => `${root}/sandboxes/${owner}/${name}`
function makeSandbox(name: string, owner: string, state = true): void {
  fs.mkdirSync(sbxDir(owner, name), { recursive: true })
  fs.writeFileSync(`${sbxDir(owner, name)}/docker-compose.yml`, `services: {}\nx-labels:\n  p9m.owner: ${JSON.stringify(owner)}\n`)
  forgetSandboxDir()
  if (state) writeState(name, { mode: 'block', baseList: true, gateway: true, entries: [] })
}
/** Everything a refused change could have written: the sandbox's rules, what it saw, the admin's settings */
const written = () => [stateOf('p9m-a'), stateOf('p9m-b'), seen.waitingOf('p9m-a'), seen.refusedOf('p9m-a'), fs.existsSync(`${root}/data/egress.json`) ? fs.readFileSync(`${root}/data/egress.json`, 'utf8') : null]

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  // A fresh install: no settings file, none read before
  _resetSettingsForTests()
  makeSandbox('p9m-a', 'alice@example.com')
  makeSandbox('p9m-b', 'bob@example.com')
  makeSandbox('p9m-c', 'alice@example.com', false)
  seen.forget('p9m-a'); seen.forget('p9m-b'); seen.forget('p9m-c')
  vi.clearAllMocks()
  gw.applyMode.mockImplementation(async () => {})
  gw.gatewayOf.mockImplementation(name => name === 'p9m-c' ? null : '10.214.1.0')
  drop.droppedOf.mockImplementation(async () => null)
  events.length = 0
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// The writing routes, each with a body that would change something
const WRITES: Array<[string, Handler, string, string, unknown]> = [
  ['PATCH egress', patch, 'PATCH', '/sandboxes/p9m-a/egress', { mode: 'monitor' }],
  ['POST entries', addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', { entries: [{ host: 'example.org' }] }],
  ['DELETE entries', removeEntry, 'DELETE', '/sandboxes/p9m-a/egress/entries', { host: 'kept.example.org' }],
  ['POST refuse', refuse, 'POST', '/sandboxes/p9m-a/egress/refuse', { host: 'waiting.example.org' }],
  ['DELETE refuse', unrefuse, 'DELETE', '/sandboxes/p9m-a/egress/refuse', { host: 'refused.example.org' }],
]

describe('who may change the rules: the owner and the admin, signed in, from this site', () => {
  beforeEach(() => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [{ host: 'kept.example.org', by: 'alice@example.com', role: 'user', at: new Date().toISOString() }] })
    seen.noteRefused('p9m-a', { host: 'waiting.example.org' }, 'not-allowed')
    seen.hide('p9m-a', { host: 'refused.example.org' })
  })
  for (const [what, h, method, p, body] of WRITES) {
    it(`${what}: no token, ADMIN_TOKEN, a user's, a scoped or a creator one (MCP calls with these): 403, nothing written`, async () => {
      const before = written()
      for (const t of TOKENS) expect((await call(h, method, p, bearer(t), body)).status, t).toBe(403)
      expect(written()).toEqual(before)
    })
    it(`${what}: another owner's session as for any sandbox of someone else (404); from another site 403; signed out 401`, async () => {
      const before = written()
      expect((await call(h, method, p, BOB, body)).status).toBe(404)
      expect((await call(h, method, p, ADMIN, body, 'https://evil.example')).status).toBe(403)
      expect((await call(h, method, p, ALICE, body, 'https://evil.example')).status).toBe(403)
      expect((await call(h, method, p, {}, body)).status).toBe(401)
      expect(written()).toEqual(before)
    })
    it(`${what}: the owner and the admin, signed in: 200`, async () => {
      expect((await call(h, method, p, ALICE, body)).status).toBe(200)
      writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [{ host: 'kept.example.org', by: 'alice@example.com', role: 'user', at: new Date().toISOString() }] })
      seen.noteRefused('p9m-a', { host: 'waiting.example.org' }, 'not-allowed')
      seen.hide('p9m-a', { host: 'refused.example.org' })
      expect((await call(h, method, p, ADMIN, body)).status).toBe(200)
    })
  }
  it('a sandbox that is not filtered (a runtime without the gateway, made before it): 409, nothing written', async () => {
    for (const [what, h, method, p, body] of WRITES) {
      expect((await call(h, method, p.replace('p9m-a', 'p9m-c'), ALICE, body)).status, what).toBe(409)
    }
    expect(stateOf('p9m-c')).toBeNull()
  })
})

describe('who may read and ask: sessions, tokens, MCP', () => {
  const get = (headers: Record<string, string>, name = 'p9m-a') => call(view, 'GET', `/sandboxes/${name}/egress`, headers)
  const ask = (headers: Record<string, string>, body: unknown = { host: 'api.example.org', reason: 'npm install' }, origin = ORIGIN) =>
    call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', headers, body, origin)
  it('reads: the owner, the admin, a user token, a scoped token, ADMIN_TOKEN; not a creator token; another owner 404', async () => {
    for (const h of [ALICE, ADMIN, bearer('p9m_alice'), bearer('p9m_scoped'), bearer('admin-secret')]) expect((await get(h)).status).toBe(200)
    expect((await get(bearer('p9m_creator'))).status).toBe(403)
    expect((await get(BOB)).status).toBe(404)
    expect((await get(bearer('p9m_scoped'), 'p9m-b')).status).toBe(404)
    expect((await get({})).status).toBe(401)
  })
  it('asks: the same callers; a session from another site 403; another owner 404', async () => {
    for (const h of [ALICE, ADMIN, bearer('p9m_alice'), bearer('p9m_scoped'), bearer('admin-secret')]) expect((await ask(h)).status).toBe(201)
    expect((await ask(bearer('p9m_creator'))).status).toBe(403)
    expect((await ask(BOB)).status).toBe(404)
    seen.forget('p9m-a')
    expect((await ask(ALICE, undefined, 'https://evil.example')).status).toBe(403)
    expect(seen.waitingOf('p9m-a')).toEqual([])
  })
  it('asking opens nothing: the line waits for the owner, with the reason as the waiting list cleans it', async () => {
    const res = await ask(bearer('p9m_scoped'), { host: 'API.example.org', port: 8443, reason: 'needed‮ for npm' })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ status: 'asked' })
    expect(stateOf('p9m-a')!.entries).toEqual([])
    expect(seen.waitingOf('p9m-a')).toEqual([expect.objectContaining({ host: 'api.example.org', port: 8443, needs: 'owner', asked: expect.objectContaining({ reason: 'needed for npm', by: 'api' }) })])
    expect(events.find(e => e.action === 'egress.request')?.detail).toEqual({ host: 'api.example.org:8443', reason: 'needed for npm', by: 'api' })
  })
  it('a private address is asked of an admin; one allowed already says so', async () => {
    await ask(ALICE, { host: '10.0.0.5', port: 5432, reason: 'db' })
    expect(seen.waitingOf('p9m-a')[0]).toMatchObject({ host: '10.0.0.5', needs: 'admin' })
    expect(await json(ask(ALICE, { host: 'github.com', reason: 'clone' }))).toMatchObject({ status: 'allowed' })
  })
  it('a request that is not one: 400; a reason over 1000 characters: 400', async () => {
    for (const b of [{ host: 'a b', reason: 'x' }, { host: 'example.org' }, { host: 'example.org:22', reason: 'x' }, { host: 'example.org', reason: 'x', extra: 1 }, [], 'nope'])
      expect((await ask(ALICE, b)).status, JSON.stringify(b)).toBe(400)
    expect((await ask(ALICE, { host: 'example.org', reason: 'x'.repeat(1001) })).status).toBe(400)
    expect(seen.waitingOf('p9m-a')).toEqual([])
  })
  it('more than 20 open requests: 429', async () => {
    for (let i = 0; i < 20; i++) expect((await ask(ALICE, { host: `h${i}.example.org`, reason: 'x' })).status).toBe(201)
    expect((await ask(ALICE, { host: 'h20.example.org', reason: 'x' })).status).toBe(429)
  })
})

describe('the view', () => {
  it("the owner sees by_admin, never the admin's name; nothing of another sandbox", async () => {
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ADMIN, { entries: [{ host: '10.0.0.5', port: 5432 }] })
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }] })
    seen.noteRefused('p9m-b', { host: 'bobs.example.org' }, 'not-allowed')
    for (const h of [ALICE, bearer('p9m_alice'), bearer('p9m_scoped')]) {
      const res = await call(view, 'GET', '/sandboxes/p9m-a/egress', h)
      const text = await res.text()
      expect(text).not.toContain('boss@example.com')
      expect(text).not.toContain('bobs.example.org')
      expect(JSON.parse(text).entries).toEqual([{ host: '10.0.0.5', port: 5432, by_admin: true }, { host: 'example.org', by_admin: false }])
    }
  })
  it('what it shows: filtered, mode, base list, entries with their end, waiting, destinations; what the caller may do', async () => {
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }], for: '1h' })
    seen.noteRefused('p9m-a', { host: 'other.example.org' }, 'not-allowed')
    const v = await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))
    expect(v).toEqual({
      filtered: 'yes', mode: 'block', private_open: false, base_list: { on: true, entries: BASE_LIST },
      entries: [{ host: 'example.org', until: expect.any(String), by_admin: false }],
      waiting: [expect.objectContaining({ host: 'other.example.org' })], refused: [], destinations: [],
      may: { change: true, monitor: true, admin: false },
    })
    expect(Date.parse(v.entries[0].until) - Date.now()).toBeGreaterThan(59 * 60_000)
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ADMIN))).may).toEqual({ change: true, monitor: true, admin: true })
    for (const t of TOKENS.slice(0, 3)) expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', bearer(t)))).may).toEqual({ change: false, monitor: false, admin: false })
    writeSettings({ ...settings(), ownersMayMonitor: false })
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).may).toEqual({ change: true, monitor: false, admin: false })
  })
  it('dropped: what the gateway dropped, when it could be read; left out when not, and for a sandbox not filtered', async () => {
    const line = { protocol: 'icmp', address: '94.199.48.135', count: 12, last: new Date().toISOString() }
    const other = { ...line, address: '198.51.100.2' }
    drop.droppedOf.mockImplementation(async () => [line, other])
    // With the names the sandbox itself looked up for the address, as they are now
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).dropped).toEqual([line, other])
    seen.rememberNames('p9m-a', 'prog.hu', ['94.199.48.135'])
    seen.rememberNames('p9m-a', 'www.prog.hu', ['94.199.48.135'])
    for (const h of [ALICE, ADMIN, bearer('p9m_alice')]) expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', h))).dropped).toEqual([{ ...line, names: ['prog.hu', 'www.prog.hu'] }, other])
    expect(drop.droppedOf).toHaveBeenCalledWith('p9m-a')
    drop.droppedOf.mockImplementation(async () => [])
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).dropped).toEqual([])
    drop.droppedOf.mockImplementation(async () => null)
    expect(await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).not.toHaveProperty('dropped')
    drop.droppedOf.mockClear()
    drop.droppedOf.mockImplementation(async () => [line])
    expect(await json(call(view, 'GET', '/sandboxes/p9m-c/egress', ALICE))).not.toHaveProperty('dropped')
    gw.gatewayOf.mockImplementation(() => null)
    expect(await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).not.toHaveProperty('dropped')
    expect(drop.droppedOf).not.toHaveBeenCalled()
  })
  it('filtered says why it is not: a runtime without the gateway, made before it, no gateway, the firewall off', async () => {
    const at = async (name: string) => (await json(call(view, 'GET', `/sandboxes/${name}/egress`, ADMIN)))
    const c = await at('p9m-c')
    expect(c).toMatchObject({ filtered: 'runtime', entries: [], waiting: [], may: { change: false } })
    boxes['p9m-c'].runtime = 'sysbox'
    try { expect((await at('p9m-c')).filtered).toBe('not-yet') } finally { boxes['p9m-c'].runtime = 'mine' }
    writeState('p9m-b', { mode: 'block', baseList: true, gateway: false, entries: [] })
    gw.gatewayOf.mockImplementation(n => n === 'p9m-a' ? '10.214.1.0' : null)
    expect((await at('p9m-b')).filtered).toBe('no-gateway')
    writeState('p9m-b', { mode: 'block', baseList: true, gateway: true, entries: [] })
    expect((await at('p9m-b')).filtered).toBe('not-yet')
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    try {
      expect(await at('p9m-b')).toMatchObject({ filtered: 'off', off_why: expect.stringMatching(/^EGRESS_FIREWALL=off in \.env/) })
      // Its owner is told it is off, not the server's details
      expect(await json(call(view, 'GET', '/sandboxes/p9m-b/egress', BOB))).not.toHaveProperty('off_why')
    } finally { vi.stubEnv('EGRESS_FIREWALL', '') }
    expect(await at('p9m-b')).not.toHaveProperty('off_why')
  })
  it('the sandbox list has egress: { mode, waiting } for a filtered sandbox', async () => {
    seen.noteRefused('p9m-a', { host: 'other.example.org' }, 'not-allowed')
    const list = (await import('../../routes/sandboxes/GET')).default
    const rows = await json(call(list, 'GET', '/sandboxes', ALICE)) as Array<{ name: string; egress?: unknown }>
    expect(rows.find(r => r.name === 'p9m-a')!.egress).toEqual({ mode: 'block', waiting: 1 })
    expect(rows.find(r => r.name === 'p9m-c')).not.toHaveProperty('egress')
  })
})

describe('allowing', () => {
  const add = (headers: Record<string, string>, body: unknown) => call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', headers, body)
  it('an owner may not open a private address, a host address, a never name or pattern, or a range that holds one: 403, nothing written', async () => {
    writeSettings({ ...settings(), never: ['evil.example', '*.bad.example', '198.51.100.0/24'] })
    for (const host of ['10.0.0.5', '192.168.1.1', '203.0.113.7', '203.0.113.0/24', 'evil.example', 'x.bad.example', '*.bad.example', '198.51.100.9', '8.0.0.0/5', '169.254.169.254', '10.214.0.2']) {
      const before = written()
      const res = await add(ALICE, { entries: [{ host: 'fine.example.org' }, { host }] })
      expect(res.status, host).toBe(403)
      expect(await res.json(), host).toEqual({ error: 'An admin must allow this', host })
      expect(written()).toEqual(before)
    }
  })
  it('the admin opens a private address (stored as the admin\'s); a never entry nobody opens: 400', async () => {
    writeSettings({ ...settings(), never: ['evil.example'] })
    expect((await add(ADMIN, { entries: [{ host: '10.0.0.5', port: 5432 }] })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toEqual([expect.objectContaining({ host: '10.0.0.5', port: 5432, role: 'admin', by: 'boss@example.com' })])
    const res = await add(ADMIN, { entries: [{ host: 'evil.example' }] })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ host: 'evil.example' })
  })
  it('a name that resolves to a private address is an entry, but decide still refuses it', async () => {
    expect((await add(ALICE, { entries: [{ host: 'intranet.example.org' }] })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toEqual([expect.objectContaining({ host: 'intranet.example.org', role: 'user', by: 'alice@example.com' })])
    expect(decide({ ip: '10.1.2.3', port: 443, sni: 'intranet.example.org', names: ['intranet.example.org'] }, policyOf('p9m-a'), new Date())).toEqual({ pass: false, reason: 'private' })
  })
  // I3: once this sandbox has seen the name resolve to a private address, an owner's entry would open nothing
  it("a name this sandbox saw resolve to a private address: the admin's (403 for an owner), as its waiting line says", async () => {
    seen.rememberNames('p9m-a', 'db.corp.example', ['10.1.2.3'])
    const before = written()
    const res = await add(ALICE, { entries: [{ host: 'db.corp.example', port: 5432 }] })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'An admin must allow this', host: 'db.corp.example', port: 5432 })
    expect(written()).toEqual(before)
    expect((await add(ADMIN, { entries: [{ host: 'db.corp.example', port: 5432 }] })).status).toBe(200)
  })
  it('entries are normalised and de-duplicated; again later, the newer one; for only 1h', async () => {
    expect((await add(ALICE, { entries: [{ host: 'Example.ORG.' }, { host: 'example.org' }, { host: 'example.org', port: 22 }] })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries.map(e => [e.host, e.port])).toEqual([['example.org', undefined], ['example.org', 22]])
    expect((await add(ALICE, { entries: [{ host: 'example.org' }], for: '1h' })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toHaveLength(2)
    expect(stateOf('p9m-a')!.entries.find(e => e.port === undefined)!.until).toBeDefined()
    for (const f of ['2h', '1d', 1, null]) expect((await add(ALICE, { entries: [{ host: 'example.net' }], for: f })).status, String(f)).toBe(400)
  })
  it("an owner's entry beside an admin's leaves the admin's as it is", async () => {
    await add(ADMIN, { entries: [{ host: 'example.org' }] })
    await add(ALICE, { entries: [{ host: 'example.org' }], for: '1h' })
    const entries = stateOf('p9m-a')!.entries
    expect(entries).toEqual([
      expect.objectContaining({ host: 'example.org', role: 'admin' }),
      expect.objectContaining({ host: 'example.org', role: 'user', until: expect.any(String) }),
    ])
    expect(entries[0].until).toBeUndefined()
  })
  it('bad bodies: 400 naming the entry; at most 200 at a time; at most 500 per sandbox', async () => {
    for (const b of [{}, { entries: [] }, { entries: 'x' }, { entries: [{ host: 'a b' }] }, { entries: [{ host: 'x.org:22' }] }, { entries: [{ host: 'x.org', port: 0 }] }, { entries: [{ host: 'x.org', extra: 1 }] }, { entries: [{ host: '1.2.3.4/0' }] }, { entries: [{ host: 'x.org' }], other: 1 }])
      expect((await add(ALICE, b)).status, JSON.stringify(b)).toBe(400)
    expect(await json(add(ALICE, { entries: [{ host: 'a b' }] }))).toMatchObject({ error: expect.stringContaining('a b') })
    const many = (n: number, from = 0) => ({ entries: Array.from({ length: n }, (_, i) => ({ host: `h${from + i}.example.org` })) })
    expect((await add(ALICE, many(201))).status).toBe(400)
    expect((await add(ALICE, many(200))).status).toBe(200)
    expect((await add(ALICE, many(200, 200))).status).toBe(200)
    expect((await add(ALICE, many(100, 400))).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toHaveLength(500)
    expect((await add(ALICE, many(1, 500))).status).toBe(400)
    expect(stateOf('p9m-a')!.entries).toHaveLength(500)
  })
  it('an allowed line leaves the waiting list; a line still refused stays', async () => {
    seen.noteRefused('p9m-a', { host: 'example.org' }, 'not-allowed')
    seen.noteRefused('p9m-a', { host: 'example.org', port: 8443 }, 'not-allowed')
    seen.noteRefused('p9m-a', { host: 'other.example.org' }, 'not-allowed')
    await add(ALICE, { entries: [{ host: 'example.org' }] })
    expect(seen.waitingOf('p9m-a').map(w => `${w.host}${w.port ? ':' + w.port : ''}`).sort()).toEqual(['example.org:8443', 'other.example.org'])
  })
  it('a never list that cannot be read: 503, saying so; nothing written', async () => {
    vi.stubEnv('EGRESS_NET', 'nonsense')
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const before = written()
      const res = await add(ADMIN, { entries: [{ host: 'example.org' }] })
      expect(res.status).toBe(503)
      expect((await res.json()).error).toMatch(/never list cannot be read/)
      expect(written()).toEqual(before)
      expect(said).toHaveBeenCalledWith(expect.stringContaining('EGRESS_NET'))
    } finally { vi.stubEnv('EGRESS_NET', ''); said.mockRestore() }
  })
  it('the audit log: egress.allow with the entries', async () => {
    await add(ALICE, { entries: [{ host: 'example.org' }, { host: 'example.net', port: 22 }], for: '1h' })
    await vi.waitFor(() => expect(events.find(e => e.action === 'egress.allow')).toMatchObject({ outcome: 'ok', detail: { entries: '2: example.org, example.net:22', for: '1h' }, target: { name: 'p9m-a' } }))
  })
  it('the audit detail of many entries: the count first, the list cut', async () => {
    await add(ALICE, { entries: Array.from({ length: 200 }, (_, i) => ({ host: `host-number-${i}.example.org` })) })
    await vi.waitFor(() => expect(events.find(e => e.action === 'egress.allow')).toBeDefined())
    const text = String(events.find(e => e.action === 'egress.allow')!.detail!.entries)
    expect(text).toMatch(/^200: host-number-0\.example\.org, /)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('ping (an admin\'s entry to a name or an address)', () => {
  const add = (headers: Record<string, string>, body: unknown) => call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', headers, body)
  const del = (headers: Record<string, string>, body: unknown) => call(removeEntry, 'DELETE', '/sandboxes/p9m-a/egress/entries', headers, body)
  it('only an admin adds one: an owner gets 403, nothing written, the batch with it too', async () => {
    for (const body of [{ entries: [{ host: 'prog.hu', ping: true }] }, { entries: [{ host: 'fine.example.org' }, { host: '1.1.1.1', ping: true }] }]) {
      const before = written()
      const res = await add(ALICE, body)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'Only an admin allows ping' })
      expect(written()).toEqual(before)
    }
    expect(pg.pingChanged).not.toHaveBeenCalled()
  })
  it('the admin adds one to a name, *.name or an address, for good or 1 hour; the owner sees it, by an admin; the gateway is told', async () => {
    expect((await add(ADMIN, { entries: [{ host: 'Prog.HU', ping: true }, { host: '*.example.org', ping: true }, { host: '1.1.1.1', ping: true }], for: '1h' })).status).toBe(200)
    expect((await add(ADMIN, { entries: [{ host: 'prog.hu', ping: true }] })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toEqual([
      expect.objectContaining({ host: '*.example.org', ping: true, role: 'admin', until: expect.any(String) }),
      expect.objectContaining({ host: '1.1.1.1', ping: true, role: 'admin' }),
      expect.objectContaining({ host: 'prog.hu', ping: true, role: 'admin', by: 'boss@example.com' }),
    ])
    expect(stateOf('p9m-a')!.entries[2].until).toBeUndefined()
    expect(pg.pingChanged).toHaveBeenCalledWith('p9m-a')
    const v = await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))
    expect(v.entries.find((e: { host: string }) => e.host === 'prog.hu')).toEqual({ host: 'prog.hu', ping: true, by_admin: true })
    // A connection entry to the same name is another entry: both stay, the ping opens no connection
    expect((await add(ALICE, { entries: [{ host: 'prog.hu' }] })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries.filter(e => e.host === 'prog.hu')).toHaveLength(2)
    expect(decide({ ip: '1.1.1.1', port: 443, names: [] }, policyOf('p9m-a'), new Date())).toEqual({ pass: false, reason: 'not-allowed' })
  })
  it('not one: a port, a range, ping not true: 400; a private address, the host\'s, a never name: 400 for the admin too', async () => {
    writeSettings({ ...settings(), never: ['evil.example'] })
    for (const e of [{ host: 'prog.hu', ping: true, port: 443 }, { host: '1.1.1.0/24', ping: true }, { host: 'prog.hu', ping: 'yes' }, { host: 'prog.hu', ping: false }, { host: 'prog.hu', ping: 1 }]) {
      expect((await add(ADMIN, { entries: [e] })).status, JSON.stringify(e)).toBe(400)
    }
    for (const host of ['10.0.0.5', '192.168.1.1', '169.254.169.254', '203.0.113.7', 'evil.example']) {
      const res = await add(ADMIN, { entries: [{ host, ping: true }] })
      expect(res.status, host).toBe(400)
      expect(await res.json(), host).toMatchObject({ host, ping: true })
    }
    expect(stateOf('p9m-a')!.entries).toEqual([])
  })
  it('removed only by an admin, as any admin\'s entry; {host, ping: true}, the connection entry left; the gateway told', async () => {
    await add(ADMIN, { entries: [{ host: 'prog.hu', ping: true }] })
    await add(ALICE, { entries: [{ host: 'prog.hu' }] })
    pg.pingChanged.mockClear()
    expect((await del(ALICE, { host: 'prog.hu', ping: true })).status).toBe(403)
    expect((await del(ADMIN, { host: 'prog.hu', ping: true })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries).toEqual([expect.objectContaining({ host: 'prog.hu', role: 'user' })])
    expect(stateOf('p9m-a')!.entries[0].ping).toBeUndefined()
    expect(pg.pingChanged).toHaveBeenCalledWith('p9m-a')
    pg.pingChanged.mockClear()
    expect((await del(ADMIN, { host: 'prog.hu', ping: true })).status).toBe(200) // gone already
    expect(pg.pingChanged).not.toHaveBeenCalled()
    expect((await del(ADMIN, { host: 'prog.hu', ping: 'yes' })).status).toBe(400)
    // Removing the connection entry does not touch ping's set
    pg.pingChanged.mockClear()
    expect((await del(ALICE, { host: 'prog.hu' })).status).toBe(200)
    expect(pg.pingChanged).not.toHaveBeenCalled()
  })
  it('the audit log: egress.allow and egress.remove name it ping prog.hu', async () => {
    await add(ADMIN, { entries: [{ host: 'prog.hu', ping: true }] })
    await del(ADMIN, { host: 'prog.hu', ping: true })
    await vi.waitFor(() => {
      expect(events.find(e => e.action === 'egress.allow')).toMatchObject({ outcome: 'ok', detail: { entries: '1: ping prog.hu' } })
      expect(events.find(e => e.action === 'egress.remove')).toMatchObject({ outcome: 'ok', detail: { host: 'ping prog.hu' } })
    })
  })
})

describe('removing and refusing', () => {
  const del = (headers: Record<string, string>, body: unknown) => call(removeEntry, 'DELETE', '/sandboxes/p9m-a/egress/entries', headers, body)
  it("the owner removes their own entry, not an admin's (403); the admin removes both", async () => {
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ADMIN, { entries: [{ host: 'example.org' }, { host: 'admin.example.org' }] })
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }] })
    expect((await del(ALICE, { host: 'example.org' })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries.map(e => `${e.host} ${e.role}`)).toEqual(['example.org admin', 'admin.example.org admin'])
    const res = await del(ALICE, { host: 'admin.example.org' })
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('boss@example.com')
    expect((await del(ALICE, { host: 'example.org' })).status).toBe(403)
    expect(stateOf('p9m-a')!.entries).toHaveLength(2)
    expect((await del(ADMIN, { host: 'Example.org' })).status).toBe(200)
    expect(stateOf('p9m-a')!.entries.map(e => e.host)).toEqual(['admin.example.org'])
  })
  it('a removed entry waits again, marked, not while an admin entry still allows it; a private one is not on the admin page unasked', async () => {
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ADMIN, { entries: [{ host: 'both.example.org' }, { host: '10.2.0.15', port: 5432 }] })
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'both.example.org' }, { host: 'own.example.org', port: 443 }] })
    await del(ALICE, { host: 'both.example.org' })
    await del(ALICE, { host: 'own.example.org', port: 443 })
    expect(seen.waitingOf('p9m-a')).toMatchObject([{ host: 'own.example.org', port: 443, was: 'removed', needs: 'owner' }])
    await del(ADMIN, { host: '10.2.0.15', port: 5432 })
    expect(seen.waitingOf('p9m-a')[0]).toMatchObject({ host: '10.2.0.15', was: 'removed', needs: 'admin' })
    const { waitingForAdmin } = await import('../../services/egress/actions')
    expect(waitingForAdmin().waiting).toEqual([])
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'own.example.org', port: 443 }] })
    expect(seen.waitingOf('p9m-a').map(w => w.host)).toEqual(['10.2.0.15'])
  })
  it('an entry whose hour is over leaves the rules and waits again, by the timer or before the next change', async () => {
    const { expireEntries } = await import('../../services/egress/actions')
    const { sandboxDir } = await import('../../services/sandboxPaths')
    const fs = await import('node:fs'), path = await import('node:path')
    const over = (host: string) => {
      const s = stateOf('p9m-a')!
      fs.writeFileSync(path.join(sandboxDir('p9m-a')!, 'egress.json'), JSON.stringify({ ...s, entries: [...s.entries, { host, port: 443, by: 'alice', role: 'user', at: '2026-01-01T00:00:00.000Z', until: '2026-01-01T01:00:00.000Z' }] }))
    }
    over('timer.example.org')
    await expireEntries()
    expect(stateOf('p9m-a')!.entries).toEqual([])
    expect(seen.waitingOf('p9m-a')).toMatchObject([{ host: 'timer.example.org', was: 'expired' }])
    over('change.example.org')
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'x.example.org' }] })
    expect(seen.waitingOf('p9m-a')[0]).toMatchObject({ host: 'change.example.org', was: 'expired' })
  })
  it('no such entry (removed already): done, nothing waits, no event; a body that is not one: 400', async () => {
    expect((await del(ALICE, { host: 'nothing.example.org' })).status).toBe(200)
    expect(seen.waitingOf('p9m-a')).toEqual([])
    expect(events).toEqual([])
    expect((await del(ALICE, { host: 'a b' })).status).toBe(400)
    expect((await del(ALICE, { host: 'x.org', port: 'x' })).status).toBe(400)
  })
  it('refusing hides the line until it is asked for again; audit egress.refuse and egress.remove', async () => {
    seen.noteRefused('p9m-a', { host: 'example.org' }, 'not-allowed')
    expect((await call(refuse, 'POST', '/sandboxes/p9m-a/egress/refuse', ALICE, { host: 'example.org' })).status).toBe(200)
    seen.noteRefused('p9m-a', { host: 'example.org' }, 'not-allowed')
    expect(seen.waitingOf('p9m-a')).toEqual([])
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }] })
    await del(ALICE, { host: 'example.org' })
    await vi.waitFor(() => {
      expect(events.find(e => e.action === 'egress.refuse')).toMatchObject({ detail: { host: 'example.org' } })
      expect(events.find(e => e.action === 'egress.remove')).toMatchObject({ detail: { host: 'example.org' } })
    })
  })
})

describe('the refused list', () => {
  const at = '/sandboxes/p9m-a/egress/refuse'
  const REFUSED = { host: 'nag.example.org', port: 443 }
  beforeEach(async () => {
    seen.noteRefused('p9m-a', REFUSED, 'not-allowed')
    await call(refuse, 'POST', at, ALICE, REFUSED)
    seen.noteRefused('p9m-a', REFUSED, 'not-allowed')
    events.length = 0
  })
  it('is in the view, with its tries, for whoever may read it, a token too', async () => {
    for (const h of [ALICE, ADMIN, bearer('p9m_scoped')]) {
      const v = await json(call(view, 'GET', '/sandboxes/p9m-a/egress', h))
      expect(v.refused).toEqual([{ ...REFUSED, at: expect.any(String), last: expect.any(String), count: 1, needs: 'owner' }])
      expect(v.waiting).toEqual([])
    }
  })
  it('Remove forgets the refusal, the next try waits; audit egress.unrefuse; gone already: done, no event; not a target: 400', async () => {
    const res = await call(unrefuse, 'DELETE', at, ALICE, REFUSED)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ refused: [], waiting: [] })
    seen.noteRefused('p9m-a', REFUSED, 'not-allowed')
    expect(seen.waitingOf('p9m-a')).toEqual([expect.objectContaining(REFUSED)])
    await vi.waitFor(() => expect(events).toEqual([expect.objectContaining({ action: 'egress.unrefuse', outcome: 'ok', detail: { host: 'nag.example.org:443' } })]))
    expect((await call(unrefuse, 'DELETE', at, ALICE, REFUSED)).status).toBe(200)
    expect(seen.waitingOf('p9m-a')).toHaveLength(1)
    expect((await call(unrefuse, 'DELETE', at, ALICE, { host: 'a b' })).status).toBe(400)
    await vi.waitFor(() => expect(events.map(e => e.outcome)).toEqual(['ok', 'failed']))
  })
  it('Allow takes it off, with the checks of a waiting line: what was private only an admin', async () => {
    const add = (h: Record<string, string>, t: unknown) => call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', h, { entries: [t] })
    expect((await add(ALICE, REFUSED)).status).toBe(200)
    expect(seen.refusedOf('p9m-a')).toEqual([])
    const db = { host: 'db.corp.example', port: 5432 }
    seen.noteRefused('p9m-a', db, 'private')
    await call(refuse, 'POST', at, ALICE, db)
    expect((await add(ALICE, db)).status).toBe(403)
    expect(seen.refusedOf('p9m-a')).toEqual([expect.objectContaining({ ...db, needs: 'admin' })])
    expect((await add(ADMIN, db)).status).toBe(200)
    expect(seen.refusedOf('p9m-a')).toEqual([])
  })
  it("the admin's list: the refused lines only an admin can open, of every sandbox", async () => {
    seen.hide('p9m-b', { host: '192.168.1.9', port: 22 })
    const w = await json(call(waiting, 'GET', '/egress/waiting', ADMIN))
    expect(w).toMatchObject({ waiting: [], more: false, refused_more: false })
    expect(w.refused).toEqual([expect.objectContaining({ sandbox: 'p9m-b', owner: 'bob@example.com', host: '192.168.1.9', port: 22, count: 0 })])
  })
})

describe('the mode', () => {
  const set = (headers: Record<string, string>, body: unknown) => call(patch, 'PATCH', '/sandboxes/p9m-a/egress', headers, body)
  it('the owner switches it and the base list; the gateway is told of a new mode', async () => {
    expect((await set(ALICE, { mode: 'monitor' })).status).toBe(200)
    expect(stateOf('p9m-a')!.mode).toBe('monitor')
    expect(gw.applyMode).toHaveBeenCalledWith('p9m-a')
    gw.applyMode.mockClear()
    expect((await set(ALICE, { base_list: false })).status).toBe(200)
    expect(stateOf('p9m-a')!.baseList).toBe(false)
    expect(gw.applyMode).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(events.filter(e => e.action === 'egress.mode').map(e => e.detail)).toEqual([{ mode: 'monitor' }, { base_list: false }]))
  })
  it('with ownersMayMonitor off the owner may not switch to monitor (403); the admin may; one in it already stays', async () => {
    writeSettings({ ...settings(), ownersMayMonitor: false })
    expect((await set(ALICE, { mode: 'monitor' })).status).toBe(403)
    expect(stateOf('p9m-a')!.mode).toBe('block')
    expect((await set(ADMIN, { mode: 'monitor' })).status).toBe(200)
    expect((await set(ALICE, { mode: 'monitor', base_list: false })).status).toBe(200)
    expect(stateOf('p9m-a')).toMatchObject({ mode: 'monitor', baseList: false })
    expect((await set(ALICE, { mode: 'block' })).status).toBe(200)
  })
  it('private open: only the admin, only in monitor mode; switching to block ends it', async () => {
    expect((await set(ALICE, { mode: 'monitor', private_open: true })).status).toBe(403)
    expect((await set(ALICE, { private_open: false })).status).toBe(403)
    expect(stateOf('p9m-a')!.mode).toBe('block')
    expect((await set(ADMIN, { private_open: true })).status).toBe(400)
    gw.applyMode.mockClear()
    expect((await set(ADMIN, { mode: 'monitor', private_open: true })).status).toBe(200)
    expect(stateOf('p9m-a')).toMatchObject({ mode: 'monitor', privateOpen: true })
    expect(gw.applyMode).toHaveBeenCalledTimes(1)
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).private_open).toBe(true)
    gw.applyMode.mockClear()
    expect((await set(ALICE, { mode: 'block' })).status).toBe(200)
    expect(stateOf('p9m-a')).not.toHaveProperty('privateOpen')
    expect(gw.applyMode).toHaveBeenCalledTimes(1)
  })
  it('bad bodies: 400', async () => {
    for (const b of [{}, { mode: 'open' }, { base_list: 'yes' }, { private_open: 1 }, { gateway: 'no' }, { gateway: false, mode: 'block' }, { mode: 'block', x: 1 }, []])
      expect((await set(ADMIN, b)).status, JSON.stringify(b)).toBe(400)
  })
  it('the gateway cannot be told: 200 with a warning, the rules saved (decide reads them)', async () => {
    gw.applyMode.mockRejectedValueOnce(new Error('docker is gone'))
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await set(ALICE, { mode: 'monitor' })
    expect(said).toHaveBeenCalledWith(expect.stringContaining('docker is gone'))
    said.mockRestore()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.warning).toMatch(/saved.*docker is gone/)
    expect(body.mode).toBe('monitor')
    expect(stateOf('p9m-a')!.mode).toBe('monitor')
  })
  it('two changes of one sandbox at once: both land', async () => {
    const [a, b] = await Promise.all([
      call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'one.example.org' }] }),
      call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'two.example.org' }] }),
      set(ALICE, { base_list: false }),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(stateOf('p9m-a')!.entries.map(e => e.host).sort()).toEqual(['one.example.org', 'two.example.org'])
    expect(stateOf('p9m-a')!.baseList).toBe(false)
  })
  it("a new never list waits for a sandbox's change under way before it tells that gateway", async () => {
    const order: string[] = []
    let go!: () => void
    gw.applyMode.mockImplementation(async (n: string) => {
      order.push(`start ${n}`)
      if (n === 'p9m-a' && !go) await new Promise<void>(r => { go = r })
      order.push(`end ${n}`)
    })
    const patching = set(ALICE, { mode: 'monitor' })
    await vi.waitFor(() => expect(order).toEqual(['start p9m-a']))
    const putting = call(putSettings, 'PUT', '/egress/settings', ADMIN, { base: [], never: ['evil.example'], new_mode: 'block', owners_may_monitor: true })
    await vi.waitFor(() => expect(order).toContain('end p9m-b'))
    expect(order.filter(o => o.endsWith('p9m-a'))).toEqual(['start p9m-a'])
    go()
    expect((await patching).status).toBe(200)
    expect((await putting).status).toBe(200)
    expect(order.filter(o => o.endsWith('p9m-a'))).toEqual(['start p9m-a', 'end p9m-a', 'start p9m-a', 'end p9m-a'])
  })
})

describe("the admin's settings and waiting list", () => {
  const put = (headers: Record<string, string>, body: unknown, origin = ORIGIN) => call(putSettings, 'PUT', '/egress/settings', headers, body, origin)
  const good = { base: ['registry.npmjs.org'], never: ['evil.example'], new_mode: 'block', owners_may_monitor: true }
  it("only the admin's session: owners, every token, another site: 403, nothing written", async () => {
    for (const h of [ALICE, BOB, ...TOKENS.map(bearer)]) {
      expect((await call(getSettings, 'GET', '/egress/settings', h)).status).toBe(403)
      expect((await call(waiting, 'GET', '/egress/waiting', h)).status).toBe(403)
      expect((await put(h, good)).status).toBe(403)
    }
    expect((await put(ADMIN, good, 'https://evil.example')).status).toBe(403)
    expect((await call(getSettings, 'GET', '/egress/settings', {})).status).toBe(401)
    expect(fs.existsSync(`${root}/data/egress.json`)).toBe(false)
  })
  it("shows the admin's own never list apart from the fixed ranges, which a PUT does not remove", async () => {
    const s = await json(call(getSettings, 'GET', '/egress/settings', ADMIN))
    expect(s).toEqual({ base: BASE_LIST, never: [], fixed_never: expect.arrayContaining(['169.254.0.0/16', '10.214.0.0/16']), new_mode: 'block', owners_may_monitor: true, firewall: { status: 'pending', why: expect.stringMatching(/still starting/) } })
    pg.pingSettingsChanged.mockClear()
    expect((await put(ADMIN, { ...good, never: ['evil.example', '169.254.0.0/16'] })).status).toBe(200)
    expect(settings().never).toEqual(['evil.example'])
    // The ping sets made anew from the new never list
    expect(pg.pingSettingsChanged).toHaveBeenCalledTimes(1)
    expect(policyOf('p9m-a').never).toContain('169.254.0.0/16')
    expect(await json(call(getSettings, 'GET', '/egress/settings', ADMIN))).toMatchObject({ never: ['evil.example'], base: ['registry.npmjs.org'] })
  })
  it('firewall: whether the firewall works this run, and why not (what was shown as in force while nothing was filtered)', async () => {
    const g = await import('../../services/egress/gateways')
    const firewall = async () => (await json(call(getSettings, 'GET', '/egress/settings', ADMIN))).firewall
    try {
      g.egressStartBegins(); g.egressStartEnds('off', g.offBecause.notOnEgressNet())
      expect(await firewall()).toEqual({ status: 'off', why: expect.stringMatching(/not on the egress-net network.*docker compose up -d/) })
      vi.stubEnv('EGRESS_FIREWALL', 'off')
      expect(await firewall()).toEqual({ status: 'off', why: expect.stringMatching(/^EGRESS_FIREWALL=off/) })
      vi.stubEnv('EGRESS_FIREWALL', '')
      g.egressStartBegins(); g.egressStartEnds({ address: '10.214.0.2' })
      expect(await firewall()).toEqual({ status: 'active' })
    } finally { vi.stubEnv('EGRESS_FIREWALL', ''); g.egressStartBegins() }
  })
  it('a line that does not parse: 400 naming it, nothing written', async () => {
    for (const [b, bad] of [[{ ...good, never: ['evil.example', 'no good'] }, 'no good'], [{ ...good, base: ['a b'] }, 'a b'], [{ ...good, never: ['x.org:22'] }, 'x.org:22']] as const) {
      const res = await put(ADMIN, b)
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain(bad)
    }
    for (const b of [{ ...good, new_mode: 'open' }, { ...good, owners_may_monitor: 'no' }, { ...good, extra: 1 }, { base: [], never: [] }])
      expect((await put(ADMIN, b)).status, JSON.stringify(b)).toBe(400)
    expect(fs.existsSync(`${root}/data/egress.json`)).toBe(false)
  })
  it('a change of the never list tells every gateway; one that fails does not stop the rest and is reported', async () => {
    gw.applyMode.mockImplementation(async (n: string) => { if (n === 'p9m-a') throw new Error('docker is gone') })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await put(ADMIN, good)
    expect(said).toHaveBeenCalledWith(expect.stringContaining('p9m-a: the gateway could not be told'))
    said.mockRestore()
    expect(res.status).toBe(200)
    expect((await res.json()).failed).toEqual([{ sandbox: 'p9m-a', error: 'docker is gone' }])
    // p9m-c has no gateway
    expect(gw.applyMode.mock.calls.map(c => c[0]).sort()).toEqual(['p9m-a', 'p9m-b'])
    gw.applyMode.mockClear()
    expect((await put(ADMIN, { ...good, base: [] })).status).toBe(200)
    expect(gw.applyMode).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(events.filter(e => e.action === 'egress.settings')).toHaveLength(2))
    expect(events.find(e => e.action === 'egress.settings')!.detail).toEqual({ base: 1, never: '1: evil.example', new_mode: 'block', owners_may_monitor: true })
  })
  it('the waiting list: the lines only an admin can open, of every sandbox', async () => {
    seen.noteRefused('p9m-a', { host: '10.0.0.5', port: 5432 }, 'private')
    seen.noteRefused('p9m-a', { host: 'example.org' }, 'not-allowed')
    seen.noteRefused('p9m-b', { host: '192.168.1.9', port: 22 }, 'private')
    const { waiting: list, more } = await json(call(waiting, 'GET', '/egress/waiting', ADMIN))
    expect(more).toBe(false)
    expect(list).toEqual(expect.arrayContaining([
      expect.objectContaining({ sandbox: 'p9m-a', owner: 'alice@example.com', host: '10.0.0.5', port: 5432, needs: 'admin' }),
      expect.objectContaining({ sandbox: 'p9m-b', owner: 'bob@example.com', host: '192.168.1.9', port: 22 }),
    ]))
    expect(list).toHaveLength(2)
  })
  it('the waiting list: at most 1000 lines, the newest first, with more', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    try {
      for (let b = 0; b < 6; b++) {
        makeSandbox(`p9m-w${b}`, 'alice@example.com')
        for (let i = 0; i < 200; i++) { vi.advanceTimersByTime(1); seen.noteRefused(`p9m-w${b}`, { host: `10.${b}.${i}.1`, port: 22 }, 'private') }
      }
      const { waiting: list, more } = await json(call(waiting, 'GET', '/egress/waiting', ADMIN))
      expect(list).toHaveLength(1000)
      expect(more).toBe(true)
      expect(list[0]).toMatchObject({ sandbox: 'p9m-w5', host: '10.5.199.1' })
      expect(list.at(-1)).toMatchObject({ sandbox: 'p9m-w1', host: '10.1.0.1' })
    } finally {
      vi.useRealTimers()
      for (let b = 0; b < 6; b++) seen.forget(`p9m-w${b}`)
    }
  })
})

describe('a damaged settings file', () => {
  const damage = () => { fs.mkdirSync(`${root}/data`, { recursive: true }); fs.writeFileSync(`${root}/data/egress.json`, 'not json') }
  let said: ReturnType<typeof vi.spyOn>
  beforeEach(() => { said = vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => said.mockRestore())

  it("the owner's two attempts, a name on the admin's never list and monitor the admin turned off: 503, nothing written; both still hold", async () => {
    writeSettings({ ...settings(), never: ['evil.example'], ownersMayMonitor: false })
    expect(settings().never).toEqual(['evil.example'])
    damage()
    const before = written()
    const a = await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'evil.example' }] })
    expect(a.status).toBe(503)
    expect((await a.json()).error).toBe(SETTINGS_UNAVAILABLE)
    expect((await call(patch, 'PATCH', '/sandboxes/p9m-a/egress', ALICE, { mode: 'monitor' })).status).toBe(503)
    expect(written()).toEqual(before)
    expect(policyOf('p9m-a').never).toContain('evil.example')
    expect(settings()).toMatchObject({ ownersMayMonitor: false, damaged: true })
    expect((await json(call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE))).may.monitor).toBe(false)
  })
  it("a 503 tells nobody but the admin's session about the file: a fixed text for an owner and every token", async () => {
    fs.mkdirSync(`${root}/data`, { recursive: true })
    fs.writeFileSync(`${root}/data/egress.json`, JSON.stringify({ base: [], never: ['planted secret entry'], newMode: 'block', ownersMayMonitor: true }))
    const plain = async (res: Response) => {
      expect(res.status).toBe(503)
      const { error } = await res.json()
      expect(error).toBe(SETTINGS_UNAVAILABLE)
      expect(error).not.toMatch(/planted|\//)
    }
    await plain(await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }] }))
    await plain(await call(patch, 'PATCH', '/sandboxes/p9m-a/egress', ALICE, { mode: 'monitor' }))
    await plain(await call(refuse, 'POST', '/sandboxes/p9m-a/egress/refuse', ALICE, { host: 'waiting.example.org' }))
    await plain(await call(unrefuse, 'DELETE', '/sandboxes/p9m-a/egress/refuse', ALICE, { host: 'waiting.example.org' }))
    await plain(await call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', ALICE, { host: 'x.example.org', reason: 'r' }))
    for (const t of ['admin-secret', 'p9m_alice', 'p9m_scoped']) {
      await plain(await call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', bearer(t), { host: 'x.example.org', reason: 'r' }))
    }
    // The admin, signed in, gets what is wrong
    const a = await call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', ADMIN, { host: 'x.example.org', reason: 'r' })
    expect(a.status).toBe(503)
    expect((await a.json()).error).toMatch(/damaged.*planted secret entry/)
    const b = await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ADMIN, { entries: [{ host: 'example.org' }] })
    expect((await b.json()).error).toMatch(/damaged/)
  })
  it('every writing sandbox route answers 503 meanwhile, for the admin too; reading still works', async () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [{ host: 'kept.example.org', by: 'alice@example.com', role: 'user', at: new Date().toISOString() }] })
    seen.noteRefused('p9m-a', { host: 'waiting.example.org' }, 'not-allowed')
    damage()
    const before = written()
    for (const [what, h, method, p, body] of [...WRITES, ['POST requests', requests, 'POST', '/sandboxes/p9m-a/egress/requests', { host: 'x.example.org', reason: 'r' }] as const]) {
      const res = await call(h, method, p, ADMIN, body)
      expect(res.status, what).toBe(503)
    }
    expect(written()).toEqual(before)
    expect((await call(view, 'GET', '/sandboxes/p9m-a/egress', ALICE)).status).toBe(200)
  })
  it('a repair tells every gateway, even when the never list it saves is the one in force', async () => {
    writeSettings({ ...settings(), never: [] })
    damage()
    expect(settings().damaged).toBe(true)
    gw.applyMode.mockClear()
    expect((await call(putSettings, 'PUT', '/egress/settings', ADMIN, { base: [], never: [], new_mode: 'block', owners_may_monitor: true })).status).toBe(200)
    expect(gw.applyMode.mock.calls.map(c => c[0]).sort()).toEqual(['p9m-a', 'p9m-b'])
  })
  it('a repair after a start with a damaged file (everything closed) tells every gateway', async () => {
    _resetSettingsForTests()
    damage()
    expect(policyOf('p9m-a').never).toEqual(['0.0.0.0/0'])
    gw.applyMode.mockClear()
    expect((await call(putSettings, 'PUT', '/egress/settings', ADMIN, { base: [], never: [], new_mode: 'block', owners_may_monitor: true })).status).toBe(200)
    expect(gw.applyMode.mock.calls.map(c => c[0]).sort()).toEqual(['p9m-a', 'p9m-b'])
  })
  it('GET settings shows the problem and what is in force; a valid PUT repairs it, the only write then', async () => {
    writeSettings({ ...settings(), never: ['evil.example'] })
    damage()
    const s = await json(call(getSettings, 'GET', '/egress/settings', ADMIN))
    expect(s).toMatchObject({ never: ['evil.example'], problem: expect.stringMatching(/damaged.*read last are in force/) })
    expect((await call(putSettings, 'PUT', '/egress/settings', ADMIN, { base: [], never: ['evil.example', 'bad.example'], new_mode: 'block', owners_may_monitor: true })).status).toBe(200)
    const after = await json(call(getSettings, 'GET', '/egress/settings', ADMIN))
    expect(after).not.toHaveProperty('problem')
    expect(after.never).toEqual(['evil.example', 'bad.example'])
    expect((await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'example.org' }] })).status).toBe(200)
  })
})

describe('egress.request in the audit log: only when what was asked changes', () => {
  const ask = (headers: Record<string, string>, host: string, reason = 'r') => call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', headers, { host, reason })
  const asked = () => events.filter(e => e.action === 'egress.request')
  it('1000 identical asks write one event; an allowed one, a 429 and a bad body none', async () => {
    for (let i = 0; i < 1000; i++) expect((await ask(bearer('p9m_scoped'), 'api.example.org', `try ${i}`)).status).toBe(201)
    await call(addEntries, 'POST', '/sandboxes/p9m-a/egress/entries', ALICE, { entries: [{ host: 'open.example.org' }] })
    expect(await json(ask(bearer('p9m_scoped'), 'open.example.org'))).toMatchObject({ status: 'allowed' })
    for (let i = 0; i < 25; i++) await ask(bearer('p9m_scoped'), `h${i}.example.org`)
    expect((await ask(bearer('p9m_scoped'), 'h99.example.org')).status).toBe(429)
    expect((await ask(bearer('p9m_scoped'), 'a b')).status).toBe(400)
    await vi.waitFor(() => expect(asked()).toHaveLength(20))
    expect(asked()[0]).toMatchObject({ outcome: 'ok', detail: { host: 'api.example.org', reason: 'try 0', by: 'api' } })
  }, 60_000)
  it('100 bodies that are not JSON or too large: no event', async () => {
    for (let i = 0; i < 50; i++) expect((await call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', bearer('p9m_scoped'), `not json ${i}`)).status).toBe(400)
    for (let i = 0; i < 50; i++) expect((await call(requests, 'POST', '/sandboxes/p9m-a/egress/requests', bearer('p9m_scoped'), JSON.stringify({ host: 'x.example.org', reason: 'x'.repeat(70_000) }))).status).toBe(413)
    await new Promise(r => setTimeout(r, 10))
    expect(asked()).toEqual([])
  })
  it('asked again after the owner refused it: a new event; at most 50 a day for a sandbox', async () => {
    for (let i = 0; i < 60; i++) {
      expect((await ask(bearer('p9m_scoped'), 'again.example.org', `reason ${i}`)).status).toBe(201)
      await call(refuse, 'POST', '/sandboxes/p9m-a/egress/refuse', ALICE, { host: 'again.example.org' })
    }
    await vi.waitFor(() => expect(events.filter(e => e.action === 'egress.refuse')).toHaveLength(60))
    expect(asked()).toHaveLength(50)
  })
})

describe('No gateway (PATCH {gateway})', () => {
  const set = (headers: Record<string, string>, body: unknown) => call(patch, 'PATCH', '/sandboxes/p9m-a/egress', headers, body)
  it("an owner's session: 403; every token, ADMIN_TOKEN too: 403; nothing done", async () => {
    expect((await set(ALICE, { gateway: false })).status).toBe(403)
    for (const t of TOKENS) expect((await set(bearer(t), { gateway: false })).status, t).toBe(403)
    expect(mig.setGateway).not.toHaveBeenCalled()
    expect(stateOf('p9m-a')!.gateway).toBe(true)
  })
  it("the admin's session: done, and back; the view after it; an event of its own", async () => {
    gw.gatewayOf.mockImplementation(() => null)
    mig.setGateway.mockImplementationOnce(async (name: string) => { writeState(name, { ...stateOf(name)!, gateway: false }) })
    const res = await set(ADMIN, { gateway: false })
    expect(res.status).toBe(200)
    expect(mig.setGateway).toHaveBeenCalledWith('p9m-a', false)
    expect((await res.json()).filtered).toBe('no-gateway')
    gw.gatewayOf.mockImplementation(() => '10.214.1.0')
    mig.setGateway.mockImplementationOnce(async (name: string) => { writeState(name, { ...stateOf(name)!, gateway: true }) })
    const back = await set(ADMIN, { gateway: true })
    expect(back.status).toBe(200)
    expect((await back.json()).filtered).toBe('yes')
    await vi.waitFor(() => expect(events.filter(e => e.action === 'egress.gateway').map(e => [e.outcome, e.detail])).toEqual([['ok', { gateway: false }], ['ok', { gateway: true }]]))
    expect(events.filter(e => e.action === 'egress.mode')).toEqual([])
  })
  it("an owner's refusal and a token's are recorded as egress.gateway too", async () => {
    await set(ALICE, { gateway: false })
    await set(bearer(TOKENS[0]), { gateway: true })
    await vi.waitFor(() => expect(events.map(e => [e.action, e.outcome])).toEqual([['egress.gateway', 'denied'], ['egress.gateway', 'denied']]))
  })
  it('an owner is refused before the body is looked at: 403 for a bad one too', async () => {
    expect((await set(ALICE, { gateway: 'no' })).status).toBe(403)
    expect((await set(ALICE, { gateway: false, mode: 'block' })).status).toBe(403)
  })
  it('what cannot be done now: the status setGateway gives', async () => {
    const { EgressError } = await import('../../services/egress/actions')
    mig.setGateway.mockRejectedValueOnce(new EgressError(409, 'p9m-a is locked: unlock it first'))
    const res = await set(ADMIN, { gateway: false })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/locked/)
  })
})

describe('the audit table', () => {
  it("the spec's seven actions: six from the routes, egress.blocked from the gateway's refusals", async () => {
    const { ACTIONS, OTHER_ACTIONS } = await import('../../services/audit/actions')
    const of = (k: string) => (ACTIONS[k] as { action?: string }).action
    expect([
      of('POST sandboxes/[name]/egress/entries'), of('DELETE sandboxes/[name]/egress/entries'), of('POST sandboxes/[name]/egress/refuse'),
      of('PATCH sandboxes/[name]/egress'), of('POST sandboxes/[name]/egress/requests'), of('PUT egress/settings'),
    ]).toEqual(['egress.allow', 'egress.remove', 'egress.refuse', 'egress.mode', 'egress.request', 'egress.settings'])
    expect(OTHER_ACTIONS).toContain('egress.blocked')
  })
})
