import { describe, it, expect, vi, beforeAll } from 'vitest'
import fs from 'fs'
import path from 'path'
import { mcpCaller, mcpInclude, mcpToolsFor } from '../../services/mcp'

vi.mock('../../services/tokens', () => ({ resolveToken: (t: string) => t === 'p9m_creator' ? { id: 't1', owner: 'alice@example.com', sandbox: null, creator: ['p9m-mine'] } : null }))
vi.mock('../../services/session', async real => ({ ...(await real<object>()), readSession: (v?: string) => v === 'good' ? { sub: 'u@x', role: 'user' } : null }))

const routesDir = path.join(__dirname, '..', '..', 'routes')
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(path.join(dir, e.name)) : /^(GET|POST|PUT|PATCH|DELETE)\.ts$/.test(e.name) ? [path.join(dir, e.name)] : [])

describe('the API routes as MCP tools', () => {
  let routes: Array<{ route: string; openapi: Record<string, unknown> }>
  beforeAll(async () => {
    routes = await Promise.all(files(routesDir).map(async f => ({
      route: path.relative(routesDir, f).replace(/\\/g, '/'),
      openapi: ((await import(f)) as { openapi?: Record<string, unknown> }).openapi ?? {},
    })))
  }, 60_000)
  const tools = () => routes.filter(r => mcpInclude({ method: '', path: r.route, openapi: r.openapi }))
  // As mcp-core gives it: the method from the file name, the path with {param}
  const asRoute = (r: { route: string; openapi: Record<string, unknown> }) => ({
    method: r.route.replace(/^.*\/([A-Z]+)\.ts$/, '$1'), path: '/' + r.route.replace(/\/[A-Z]+\.ts$/, '').replace(/\[([^\]]+)\]/g, '{$1}'), openapi: r.openapi,
  })
  const namesFor = (p: Parameters<typeof mcpToolsFor>[0]) => routes.map(asRoute).filter(mcpToolsFor(p)).map(r => (r.openapi.mcp as { name: string }).name).sort()

  it('a token for one sandbox sees only the tools it may call; a token for all of them sees every tool', () => {
    const scoped = namesFor({ sub: 'u@x', role: 'user', via: 'token', sandbox: 'p9m-shop' })
    for (const n of ['wake_sandbox', 'sleep_sandbox', 'restart_sandbox', 'get_sandbox', 'list_sandboxes', 'set_sleep_settings', 'who_am_i']) expect(scoped).toContain(n)
    for (const n of ['create_sandbox', 'archive_sandbox', 'create_token', 'list_tokens', 'add_ssh_key', 'sandbox_summary', 'add_sandbox_mount', 'remove_sandbox_mount']) expect(scoped).not.toContain(n)
    expect(scoped).toContain('list_sandbox_mounts')
    expect(namesFor({ sub: 'u@x', role: 'user', via: 'token' })).toHaveLength(tools().length)
  })

  // Agents read a sandbox's backups; turning them on or off, backing up and restoring are for people only
  it('no tool changes or restores backups, not even for the admin token; a token reads them', () => {
    const backupRoutes = routes.map(asRoute).filter(r => r.path.startsWith('/sandboxes/') && r.path.includes('/backups'))
    expect(backupRoutes.map(r => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /sandboxes/{name}/backups', 'POST /sandboxes/{name}/backups', 'POST /sandboxes/{name}/backups/{id}/restore', 'PUT /sandboxes/{name}/backups',
    ])
    for (const p of [{ sub: 'admin', role: 'admin', via: 'admin-token' }, { sub: 'u@x', role: 'user', via: 'token' }, { sub: 'u@x', role: 'user', via: 'token', sandbox: 'p9m-shop' }] as const) {
      expect(backupRoutes.filter(mcpToolsFor(p)).map(r => r.method), p.via).toEqual(['GET'])
    }
  })

  // Agents read the outgoing rules and ask for an address; allowing, refusing, removing and the mode are for people only
  it('the outgoing traffic has exactly two tools, to read and to ask, for every token', () => {
    const egress = routes.filter(r => r.route.includes('egress/'))
    expect(egress.filter(r => mcpInclude({ method: '', path: r.route, openapi: r.openapi })).map(r => `${r.route} ${(r.openapi.mcp as { name: string }).name}`).sort()).toEqual([
      'sandboxes/[name]/egress/GET.ts get_sandbox_egress', 'sandboxes/[name]/egress/requests/POST.ts request_sandbox_egress',
    ])
    expect(namesFor({ sub: 'u@x', role: 'user', via: 'token', sandbox: 'p9m-shop' }).filter(n => n.includes('egress'))).toEqual(['get_sandbox_egress', 'request_sandbox_egress'])
    const ask = routes.find(r => r.route === 'sandboxes/[name]/egress/requests/POST.ts')!
    expect(String(ask.openapi.description)).toMatch(/does not open anything/)
  })

  it('every tool has its own valid name', () => {
    const names = tools().map(r => (r.openapi.mcp as { name?: string } | undefined)?.name)
    expect(names.filter(n => !n), 'routes without an mcp.name').toEqual([])
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]{0,63}$/)
    expect(new Set(names).size).toBe(names.length)
  })

  it('waking and sleeping are tools; pages, login, wake, streams and the zip export are not', () => {
    const byRoute = Object.fromEntries(tools().map(r => [r.route, (r.openapi.mcp as { name: string }).name]))
    expect(byRoute['sandboxes/[name]/start/POST.ts']).toBe('wake_sandbox')
    expect(byRoute['sandboxes/[name]/stop/POST.ts']).toBe('sleep_sandbox')
    for (const r of ['wake/GET.ts', 'login/POST.ts', 'index/GET.ts', 'v2/auth/GET.ts', 'sandboxes/[name]/logs/stream/GET.ts', 'sandboxes/[name]/export/POST.ts'])
      expect(byRoute[r], r).toBeUndefined()
  })
})

describe('mcpCaller', () => {
  const req = (headers: Record<string, string>) => new Request('http://localhost/mcp', { method: 'POST', headers })
  it('lets a token in', () => {
    vi.stubEnv('ADMIN_TOKEN', 'admin-secret-token-123')
    try { expect(mcpCaller(req({ authorization: 'Bearer admin-secret-token-123' }))).toMatchObject({ sub: 'admin', via: 'admin-token' }) } finally { vi.unstubAllEnvs() }
  })
  it('401 for a creator token (it is no MCP credential)', () => {
    expect((mcpCaller(req({ authorization: 'Bearer p9m_creator' })) as Response).status).toBe(401)
  })
  it('401 without one, or with a browser session only (the tools would not get its cookie)', () => {
    expect((mcpCaller(req({})) as Response).status).toBe(401)
    expect((mcpCaller(req({ authorization: 'Bearer nope' })) as Response).status).toBe(401)
    expect((mcpCaller(req({ cookie: 'p9m_session=good' })) as Response).status).toBe(401)
  })
})
