import { describe, it, expect, vi, beforeAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// Every API route the server serves, called by Bob three ways: with his own access token, and with his browser session
// in the console with USER_CONSOLE=advanced and =true. Alice's sandbox is the one in the paths: none of it is Bob's.
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://console.p9m.dev')
vi.stubEnv('UI_HOST', 'console.p9m.dev')
vi.stubEnv('USER_HOST', 'sbx.p9m.dev')
vi.stubEnv('USER_PREFS_FILE', path.join(path.dirname(process.env.REGISTRY_SCANS_FILE!), 'user-prefs.json'))
// On, so its admin check is reached
vi.stubEnv('HUB_ENABLED', 'true')

const { alice, bob } = vi.hoisted(() => ({
  alice: { name: 'p9m-alice', owner: 'alice@example.com', runtime: 'sysbox', status: 'running', tunnel_urls: [] as string[], apps: [] },
  // Asleep: what would reach into it (files, containers, logs) answers so, without a Docker
  bob: { name: 'p9m-bob', owner: 'bob@example.com', runtime: 'sysbox', status: 'exited', tunnel_urls: [] as string[], apps: [] },
}))
vi.mock('../../services/sandbox', async orig => ({
  ...await orig<Record<string, unknown>>(),
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => { const s = [alice, bob].find(s => s.name === name); if (!s) throw new Error(`Sandbox not found: ${name}`); return s }),
    sandboxMeta: vi.fn(async (_caller: unknown, name: string) => { const s = [alice, bob].find(s => s.name === name); if (!s) throw new Error(`Sandbox not found: ${name}`); return s }),
    listSandboxes: vi.fn(async (_caller: unknown, f?: (s: typeof alice) => boolean) => [alice, bob].filter(s => !f || f(s))),
    listSandboxStates: vi.fn(async () => [alice, bob]),
  },
}))
vi.mock('../../services/tokens', async orig => {
  const real = await orig<typeof import('../../services/tokens')>()
  return { ...real, tokenIsLive: (id: string, ...a: []) => id === 'tb' || real.tokenIsLive(id, ...a), resolveToken: (t: string) => t === 'p9m_bob' ? { id: 'tb', owner: 'bob@example.com', sandbox: null } : real.resolveToken(t) }
})
// No Docker at all, on a machine that has one too: every call to it fails, the same for the token and the session
const noDocker = vi.hoisted(() => {
  const err = () => Object.assign(new Error('no Docker in this test'), { code: 'ENODOCKER' })
  const dead = (): unknown => new Proxy(function () {}, {
    get: (_t, k) => k === 'then' ? (_ok: unknown, no: (e: Error) => void) => no(err())
      : k === 'catch' ? (f: (e: Error) => unknown) => Promise.reject(err()).catch(f)
        : k === 'finally' ? (f: () => void) => Promise.reject(err()).finally(f)
          : typeof k === 'symbol' ? undefined : dead(),
    apply: () => dead(),
    construct: () => dead() as object,
  })
  const spawn = (cmd: string) => { if (cmd === 'docker') throw err(); throw new Error(`not in this test: ${cmd}`) }
  return { dead, spawn }
})
vi.mock('dockerode', () => ({ default: noDocker.dead() }))
for (const m of ['child_process', 'node:child_process']) {
  vi.doMock(m, async () => {
    const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    return { ...real, default: { ...real, spawn: noDocker.spawn, execFile: noDocker.spawn }, spawn: noDocker.spawn, execFile: noDocker.spawn }
  })
}
// No Docker here: a create Bob may make answers as if made
vi.mock('../../services/sandboxCreate', () => ({ createSandboxRequest: vi.fn(async () => Response.json({ name: 'p9m-bob' }, { status: 201 })) }))

const { createSession } = await import('../../services/session')
const { userSessionAllows } = await import('../../services/principal')

const ROUTES = path.join(process.cwd(), 'routes')
const PARAMS: Record<string, string> = { name: alice.name, id: 'nope', app: 'web', digest: `sha256:${'0'.repeat(64)}`, sub: 'alice@example.com', token: 'nope', file: 'x' }
interface Route { key: string; method: string; url: string; file: string }
function apiRoutes(name = alice.name): Route[] {
  const params: Record<string, string> = { ...PARAMS, name }
  const out: Route[] = []
  const walk = (dir: string, at: string[]) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, [...at, e.name])
      else if (/^(GET|POST|PUT|PATCH|DELETE)\.ts$/.test(e.name)) {
        const method = e.name.slice(0, -3)
        const url = '/' + at.map(s => s.replace(/^\[(.+)\]$/, (_, p: string) => encodeURIComponent(params[p] ?? p))).join('/')
        out.push({ key: `${method} ${at.join('/')}`, method, url, file: full })
      }
    }
  }
  walk(ROUTES, [])
  return out.sort((a, b) => a.key.localeCompare(b.key))
}

// What gets a route past its own checks of the request, to where it decides who may
const BODIES: Record<string, unknown> = { 'PATCH sandboxes/[name]': { idle_timeout: '1h' } }
const QUERIES: Record<string, string> = { 'DELETE sandboxes/[name]/mounts': '?target=/mnt/x' }

const cookie = `p9m_session=${createSession('bob@example.com', 'user')}`
const host = 'console.p9m.dev'
type Who = 'token' | 'session'
function request(r: Route, who: Who, site = 'same-origin'): Request {
  const headers: Record<string, string> = { host, 'content-type': 'application/json' }
  if (who === 'token') headers.authorization = 'Bearer p9m_bob'
  // From the console's own page, as its fetch() sends it
  else { headers.cookie = cookie; headers.origin = `http://${host}`; headers['sec-fetch-site'] = site }
  const body = BODIES[r.key] ?? {}
  return new Request(`http://${host}${r.url}${QUERIES[r.key] ?? ''}`, { method: r.method, headers, ...(r.method === 'GET' ? {} : { body: JSON.stringify(body) }) })
}

const handlers = new Map<string, { api: boolean; principal: boolean; run: (req: Request) => Promise<Response> }>()
async function call(r: Route, who: Who, console: 'advanced' | 'true', site?: string): Promise<Response> {
  vi.stubEnv('USER_CONSOLE', console)
  const h = handlers.get(r.key)!
  return Promise.race([
    Promise.resolve().then(() => h.run(request(r, who, site))).catch(() => new Response(null, { status: 598 })),
    new Promise<Response>(resolve => setTimeout(() => resolve(new Response(null, { status: 599 })), 5000)),
  ])
}
async function status(r: Route, who: Who, console: 'advanced' | 'true', site?: string): Promise<number> {
  const res = await call(r, who, console, site)
  await res.body?.cancel().catch(() => {})
  // A handler that threw, or did not answer: not an answer to compare
  expect([598, 599], `${r.key} (${who}, ${console}): threw or hung`).not.toContain(res.status)
  return res.status
}

beforeAll(async () => {
  for (const r of apiRoutes()) {
    const mod = await import(r.file) as { default: (req: Request) => Promise<Response>; openapi?: { summary?: unknown } }
    const src = fs.readFileSync(r.file, 'utf8')
    // The API: what the OpenAPI document lists (the pages, sign-in, wake and registry auth have none)
    handlers.set(r.key, { api: typeof mod.openapi?.summary === 'string', principal: /requirePrincipal|Route\(req/.test(src), run: mod.default })
  }
}, 120_000)

const api = (name?: string) => apiRoutes(name).filter(r => handlers.get(r.key)!.api)

// Where a session and a token differ on purpose, whatever USER_CONSOLE says
const SESSION_ONLY = [
  // Outgoing traffic and the lock: only someone signed in, never an agent's token
  'DELETE sandboxes/[name]/egress/entries', 'PATCH sandboxes/[name]/egress', 'POST sandboxes/[name]/egress/entries', 'POST sandboxes/[name]/egress/refuse',
  'DELETE sandboxes/[name]/egress/refuse',
  // The Keys tab: an agent's token neither sees nor gives what the sandbox may use
  'GET sandboxes/[name]/keys', 'PUT sandboxes/[name]/keys/github', 'DELETE sandboxes/[name]/keys/github', 'PUT sandboxes/[name]/keys/p9m/[entry]', 'DELETE sandboxes/[name]/keys/p9m/[entry]',
  'DELETE sandboxes/[name]/lock', 'POST sandboxes/[name]/lock',
  // The browser's idle timer
  'GET me/active', 'POST me/active',
  // A certificate outlives the token that made it, and is not a token's to take away
  'POST certificates', 'DELETE certificates/[id]', 'POST certificates/invitations', 'DELETE certificates/invitations/[id]',
  'POST sandboxes/[name]/project-command',
  // What an agent deleted by mistake must still be there
  'DELETE archives/[id]',
]
const TOKEN_ONLY = [
  // A token revoking itself (the desktop app signing out): a session has no token to revoke
  'DELETE tokens/self',
]

// GET /me says how one called (via, and a token's id): the rest is the same
function normalised(r: Route, text: string): unknown {
  if (r.key !== 'GET me') return text
  const { via: _via, tokenId: _id, ...rest } = JSON.parse(text) as Record<string, unknown>
  return rest
}

// Refused to a user however they call: each route's own check, not a list
const ADMIN_ONLY = [
  'GET audit', 'GET audit/export', 'GET audit/verify', 'POST audit/events',
  'GET users', 'DELETE users/[sub]',
  'GET egress/settings', 'PUT egress/settings', 'GET egress/waiting',
  'POST hub/feed-key',
  'PUT sandboxes/[name]/app-names', 'POST sandboxes/[name]/copy-claim',
  'POST sandboxes/[name]/mounts', 'DELETE sandboxes/[name]/mounts',
]

describe("USER_CONSOLE=advanced: a user's session gets what their access token gets", () => {
  it("another's sandbox: refused on every route, as to the token (a session-only change: refused as not found)", async () => {
    const rows: string[] = []
    for (const r of api().filter(r => r.key.includes('[name]'))) {
      const [token, session] = [await status(r, 'token', 'advanced'), await status(r, 'session', 'advanced')]
      rows.push(`${r.key} ${token} ${session}`)
      // A user's audit of a sandbox: only what was recorded while it was theirs, here nothing (tests/routes/audit.test.ts)
      if (r.key === 'GET sandboxes/[name]/audit') {
        const body = await (await call(r, 'session', 'advanced')).json() as { events: unknown[] }
        expect(body.events, r.key).toEqual([])
        continue
      }
      // Every one of them decides on the owner first (the bodies above get them past their own checks of the request)
      expect([403, 404], `${r.key}: token ${token}`).toContain(token)
      expect([403, 404], `${r.key}: session ${session}`).toContain(session)
    }
    expect(rows.length).toBeGreaterThan(40)
  }, 120_000)

  // Bob's own sandbox too, every method: no Docker here (above), so what needs it fails, alike for both; asleep, its
  // files, containers and logs say so. The token goes first, so a change the session repeats meets the same state.
  it('every API route answers the session as the token, the same answer for a read, but where they differ on purpose', async () => {
    const differ: string[] = []
    for (const r of [...api(), ...api(bob.name).filter(r => r.key.includes('[name]'))]) {
      const t = await call(r, 'token', 'advanced'), sess = await call(r, 'session', 'advanced')
      for (const [who, res] of [['token', t], ['session', sess]] as const) expect([598, 599], `${r.key} (${who}): threw or hung`).not.toContain(res.status)
      if (t.status !== sess.status) { differ.push(r.key); await t.body?.cancel(); await sess.body?.cancel(); continue }
      if (r.method !== 'GET') { await t.body?.cancel(); await sess.body?.cancel(); continue }
      // A stream that does not end (the logs): its type only
      if (t.headers.get('content-type')?.startsWith('text/event-stream')) {
        expect(sess.headers.get('content-type'), r.url).toBe(t.headers.get('content-type'))
        await t.body?.cancel(); await sess.body?.cancel(); continue
      }
      expect(normalised(r, await sess.text()), r.url).toEqual(normalised(r, await t.text()))
    }
    expect([...new Set(differ)].sort()).toEqual([...SESSION_ONLY, ...TOKEN_ONLY].sort())
  }, 300_000)

  it('the admin-only routes are refused to both', async () => {
    const all = api()
    for (const key of ADMIN_ONLY) {
      const r = all.find(r => r.key === key)
      expect(r, key).toBeDefined()
      expect([await status(r!, 'token', 'advanced'), await status(r!, 'session', 'advanced')], key).toEqual([403, 403])
    }
    // The disk limit, even of their own sandbox, is the admin's too
    const own = { key: 'PATCH sandboxes/[name]', method: 'PATCH', url: `/sandboxes/${bob.name}`, file: '' }
    BODIES[own.key] = { disk: '30g' }
    try { expect(await status(own, 'session', 'advanced')).toBe(403) } finally { BODIES[own.key] = { idle_timeout: '1h' } }
  })
})

// A sandbox's app is same-site with the console (a sibling *.<domain>): its requests carry the cookie (SameSite=Lax)
describe("a session's request from another site or a sibling host", () => {
  it('is refused on every API route, the admin-only ones and with true too; a token is not affected', async () => {
    for (const r of api().filter(r => handlers.get(r.key)!.principal)) {
      for (const site of ['same-site', 'cross-site']) {
        expect(await status(r, 'session', 'advanced', site), `${r.key} ${site}`).toBe(403)
        expect(await status(r, 'session', 'true', site), `${r.key} ${site}`).toBe(403)
      }
    }
    const content = api(bob.name).find(r => r.key === 'GET sandboxes/[name]/files/content')!
    expect(await status(content, 'session', 'advanced', 'none')).toBe(409) // typed in: as from its own page
    expect(await status(content, 'token', 'advanced', 'same-site')).toBe(409)
  }, 120_000)
})

describe("USER_CONSOLE=true: a user's session only what the Simple view needs, as before", () => {
  it('refused on every route not on its list; the rest as with advanced', async () => {
    for (const r of api()) {
      const [simple, advanced] = [await status(r, 'session', 'true'), await status(r, 'session', 'advanced')]
      const listed = userSessionAllows(r.method, r.url)
      if (listed || !handlers.get(r.key)!.principal) expect(simple, r.key).toBe(advanced)
      else expect(simple, r.key).toBe(403)
    }
  }, 300_000)
})
