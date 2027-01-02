import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'https://console.p9m.dev')
vi.stubEnv('UI_HOST', 'console.p9m.dev')

const { createSession } = await import('../../services/session')
const { getPrincipal, requirePrincipal, userSessionAllows } = await import('../../services/principal')
const { mcpCaller } = await import('../../services/mcp')
const { userConsoleMode } = await import('../../services/userHost')
const created = vi.hoisted(() => ({ name: 'shop', ca_cert: 'CA', client_cert: 'CERT', client_key: 'KEY', registry_username: 'u', registry_password: 'PW', tunnel_urls: [] }))
vi.mock('../../services/sandboxCreate', () => ({ createSandboxRequest: vi.fn(async () => Response.json(created, { status: 201 })) }))
const createPost = (await import('../../routes/sandboxes/POST')).default
const { bodyLimit, DEFAULT_BODY_MAX } = await import('../../services/bodyLimit')

const cookie = `__Host-p9m_session=${createSession('bob@example.com', 'user')}`
const req = (method: string, p: string, { host = 'console.p9m.dev', origin = `https://${host}` }: { host?: string; origin?: string } = {}) =>
  new Request(`http://localhost${p}`, { method, headers: { host, cookie, origin } })
const status = (r: unknown) => r instanceof Response ? r.status : 200

beforeEach(() => { vi.stubEnv('USER_HOST', 'sbx.p9m.dev'); vi.stubEnv('USER_CONSOLE', 'true') })
afterEach(() => { vi.stubEnv('USER_HOST', 'off'); vi.stubEnv('USER_CONSOLE', '') })

describe("USER_CONSOLE: a user's browser session at the API", () => {
  it('only the literal true (any case) turns it on', () => {
    for (const v of ['', 'false', 'yes', '1']) { vi.stubEnv('USER_CONSOLE', v); expect(getPrincipal(req('GET', '/sandboxes'))).toBeNull() }
    vi.stubEnv('USER_CONSOLE', 'TRUE')
    expect(getPrincipal(req('GET', '/sandboxes'))).toEqual({ sub: 'bob@example.com', role: 'user', via: 'session' })
  })
  it("on the console's address only: the users' reaches no API, as before", () => {
    expect(status(requirePrincipal(req('GET', '/sandboxes', { host: 'sbx.p9m.dev' })))).toBe(401)
    vi.stubEnv('USER_HOST', 'off') // one address for everyone
    expect(status(requirePrincipal(req('GET', '/sandboxes')))).toBe(200)
  })
  it('someone no longer allowed to sign in: nothing', () => {
    vi.stubEnv('OIDC_ALLOWED_DOMAINS', 'partner.org')
    try { expect(getPrincipal(req('GET', '/sandboxes'))).toBeNull() } finally { vi.stubEnv('OIDC_ALLOWED_DOMAINS', '') }
  })
  it('what is not in the Simple view is refused', () => {
    expect(status(requirePrincipal(req('GET', '/tokens')))).toBe(403)
    expect(status(requirePrincipal(req('GET', '/sandboxes/p9m-shop/files')))).toBe(403)
  })
  it('the Docker keys are not given in the details', () => {
    expect(status(requirePrincipal(req('GET', '/sandboxes/p9m-shop')))).toBe(200)
    for (const q of ['include_keys=true', 'x=1&include_keys=true', 'include%5Fkeys=true', 'include_keys=']) {
      expect(status(requirePrincipal(req('GET', `/sandboxes/p9m-shop?${q}`))), q).toBe(403)
    }
  })
  it('nor in the answer to a create; a token still gets them', async () => {
    const body = await (await createPost(req('POST', '/sandboxes'))).json()
    expect(body).toEqual({ name: 'shop', registry_username: 'u', tunnel_urls: [] })
    vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
    const res = await createPost(new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: 'Bearer admin-secret' } }))
    expect([res.status, await res.json()]).toEqual([201, created])
  })
  it("a change asked for by another page, the users' address's included, is refused", () => {
    expect(status(requirePrincipal(req('POST', '/sandboxes')))).toBe(200)
    for (const origin of ['https://sbx.p9m.dev', 'https://shop-web.p9m.dev', 'https://evil.example']) {
      expect(status(requirePrincipal(req('POST', '/sandboxes', { origin })))).toBe(403)
    }
  })
  it('is no way into /mcp, nor to a large upload', () => {
    expect(status(mcpCaller(req('POST', '/mcp')))).toBe(401)
    expect(bodyLimit('PUT', '/sandboxes/p9m-shop/files/content', new Headers({ host: 'console.p9m.dev', cookie }))).toBe(DEFAULT_BODY_MAX)
  })
})

// Every route there is, so one added later shows up here: closed until it is put on the list on purpose
describe("the routes a user's browser session may call", () => {
  const routes = (dir: string, at = ''): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? routes(path.join(dir, e.name), `${at}/${e.name.replace(/^\[(.+)\]$/, 'some-$1')}`) : /^[A-Z]+\.ts$/.test(e.name) ? [`${e.name.slice(0, -3)} ${at}`] : [])
  it('are these', () => {
    const open = routes(path.join(process.cwd(), 'routes')).filter(r => userSessionAllows(r.split(' ')[0], r.split(' ')[1])).sort()
    expect(open).toEqual([
      'DELETE /archives/some-id',
      'DELETE /certificates/invitations/some-id',
      'DELETE /certificates/some-id',
      'DELETE /sandboxes/some-name',
      'DELETE /sandboxes/some-name/claude-login',
      'DELETE /sandboxes/some-name/egress/entries',
      'DELETE /sandboxes/some-name/egress/refuse',
      'DELETE /sandboxes/some-name/keys/github',
      'DELETE /sandboxes/some-name/keys/p9m/some-entry',
      'DELETE /sandboxes/some-name/lock',
      'GET /archives',
      'GET /certificates',
      'GET /certificates/invitations',
      'GET /certificates/required',
      'GET /me',
      'GET /runtimes',
      'GET /sandboxes',
      'GET /sandboxes/some-name',
      'GET /sandboxes/some-name/backups',
      'GET /sandboxes/some-name/egress',
      'GET /sandboxes/some-name/keys',
      'GET /sandboxes/some-name/ports',
      'GET /templates',
      'GET /templates/some-name',
      'PATCH /sandboxes/some-name',
      'PATCH /sandboxes/some-name/egress',
      'POST /certificates',
      'POST /certificates/invitations',
      'POST /sandboxes',
      'POST /sandboxes/some-name/backups',
      'POST /sandboxes/some-name/backups/some-id/restore',
      'POST /sandboxes/some-name/deep-sleep',
      'POST /sandboxes/some-name/docker-keys',
      'POST /sandboxes/some-name/egress/entries',
      'POST /sandboxes/some-name/egress/refuse',
      'POST /sandboxes/some-name/egress/requests',
      'POST /sandboxes/some-name/export',
      'POST /sandboxes/some-name/keep-awake',
      'POST /sandboxes/some-name/lock',
      'POST /sandboxes/some-name/project-command',
      'POST /sandboxes/some-name/start',
      'POST /sandboxes/some-name/stop',
      'PUT /me/theme',
      'PUT /sandboxes/some-name/backups',
      'PUT /sandboxes/some-name/keys/github',
      'PUT /sandboxes/some-name/keys/p9m/some-entry',
      'PUT /sandboxes/some-name/ports',
      'PUT /sandboxes/some-name/title',
    ])
  })
  it('a fixed route under /sandboxes is no sandbox', () => {
    expect(userSessionAllows('GET', '/sandboxes/summary')).toBe(false)
  })
})

// USER_CONSOLE=advanced: the session gets what the user's own token gets, the route code deciding as for the token
describe("USER_CONSOLE=advanced: a user's browser session at the API", () => {
  beforeEach(() => vi.stubEnv('USER_CONSOLE', 'advanced'))
  const routes = (dir: string, at = ''): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? routes(path.join(dir, e.name), `${at}/${e.name.replace(/^\[(.+)\]$/, 'some-$1')}`) : /^[A-Z]+\.ts$/.test(e.name) ? [`${e.name.slice(0, -3)} ${at}`] : [])

  it('true is simple, advanced (any case) advanced, anything else off', () => {
    const mode = (v: string) => userConsoleMode({ USER_CONSOLE: v })
    expect([mode('true'), mode('TRUE'), mode('advanced'), mode(' Advanced '), mode(''), mode('false'), mode('yes')])
      .toEqual(['simple', 'simple', 'advanced', 'advanced', 'off', 'off', 'off'])
  })
  it('passes requirePrincipal on every route, as an access token does (the routes check the rest)', () => {
    for (const r of routes(path.join(process.cwd(), 'routes'))) {
      const [method, p] = r.split(' ')
      expect(status(requirePrincipal(req(method, p))), r).toBe(200)
    }
  })
  it("on the console's address only; changes from this page only; never the Docker keys in the details", () => {
    expect(status(requirePrincipal(req('GET', '/tokens', { host: 'sbx.p9m.dev' })))).toBe(401)
    expect(status(requirePrincipal(req('POST', '/tokens', { origin: 'https://evil.example' })))).toBe(403)
    expect(status(requirePrincipal(req('POST', '/tokens', { origin: 'https://sbx.p9m.dev' })))).toBe(403)
    expect(status(requirePrincipal(req('GET', '/sandboxes/p9m-shop?include_keys=true')))).toBe(403)
  })
  it('the Files upload gets its size; /mcp stays for tokens', () => {
    vi.stubEnv('FILES_MAX_UPLOAD', '100m')
    expect(bodyLimit('PUT', '/sandboxes/p9m-shop/files/content', new Headers({ host: 'console.p9m.dev', cookie }))).toBeGreaterThan(DEFAULT_BODY_MAX)
    expect(bodyLimit('PUT', '/sandboxes/p9m-shop/files/content', new Headers({ host: 'sbx.p9m.dev', cookie }))).toBe(DEFAULT_BODY_MAX)
    expect(status(mcpCaller(req('POST', '/mcp')))).toBe(401)
  })
  it('true still holds the session to its list', () => {
    vi.stubEnv('USER_CONSOLE', 'true')
    expect(status(requirePrincipal(req('GET', '/tokens')))).toBe(403)
  })
})
