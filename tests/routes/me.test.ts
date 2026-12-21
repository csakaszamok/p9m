import { describe, it, expect, vi } from 'vitest'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
const G = 1024 ** 3
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => (t === 'p9m_u' ? { owner: 'u@example.com', sandbox: null } : null)) }))
let limit: number | null = null
vi.mock('../../services/quota', () => ({ quotaStatus: vi.fn(async () => ({ quota: null, sandbox_count: 0 })), serverLimit: () => limit, serverUsed: async () => 5, runningStatus: async (p: { role: string }) => ({ max_running: p.role === 'admin' ? null : 1, running: 1 }) }))
vi.mock('../../services/docker', () => ({ hostResources: vi.fn(async () => ({ cpus: 20, memory: 32 * G })) }))
vi.mock('../../services/sandbox', () => ({ sandboxService: { listSandboxStates: vi.fn(async () => []) } }))
const { default: me } = await import('../../routes/me/GET')
const req = (t: string) => new Request('http://localhost/me', { headers: { Authorization: `Bearer ${t}` } })

describe('GET /me resources', () => {
  it('gives the defaults and the ceiling; the host size only to the admin', async () => {
    expect((await (await me(req('p9m_u'))).json()).resources).toEqual({ defaults: { cpus: 2, memory: 4 * G }, ceiling: { cpus: 4, memory: 8 * G }, host: null })
    expect((await (await me(req('admin-secret'))).json()).resources.host).toEqual({ cpus: 20, memory: 32 * G })
  })
})

describe('GET /me server_full', () => {
  it('true for a user once the server limit is reached; never for the admin', async () => {
    expect((await (await me(req('p9m_u'))).json()).server_full).toBe(false)
    limit = 5
    expect((await (await me(req('p9m_u'))).json()).server_full).toBe(true)
    expect((await (await me(req('admin-secret'))).json()).server_full).toBe(false)
    limit = 6
    expect((await (await me(req('p9m_u'))).json()).server_full).toBe(false)
  })
})

describe('GET /me running', () => {
  it("the caller's running sandboxes and limit", async () => {
    expect(await (await me(req('p9m_u'))).json()).toMatchObject({ max_running: 1, running: 1 })
    expect((await (await me(req('admin-secret'))).json()).max_running).toBeNull()
  })
})

// The topbar shows them to everyone: the sign-in page does already, publicly
describe('GET /me server_places', () => {
  it("the server's places, taken and the limit, for a user and the admin; null without a limit", async () => {
    limit = 200
    expect((await (await me(req('p9m_u'))).json()).server_places).toEqual({ used: 5, limit: 200 })
    expect((await (await me(req('admin-secret'))).json()).server_places).toEqual({ used: 5, limit: 200 })
    limit = null
    expect((await (await me(req('p9m_u'))).json()).server_places).toBeNull()
  })
})

describe('the Simple / Advanced view', () => {
  it('GET /me says which view the caller has; PUT /me/view changes it, and only to simple or advanced', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
    vi.stubEnv('USER_PREFS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'p.json'))
    expect((await (await me(req('admin-secret'))).json()).view).toBe('advanced')
    const { default: put } = await import('../../routes/me/view/PUT')
    const set = (view: unknown) => put(new Request('http://localhost/me/view', { method: 'PUT', headers: { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ view }) }))
    expect((await set('simple')).status).toBe(200)
    expect((await (await me(req('admin-secret'))).json()).view).toBe('simple')
    expect((await set('expert')).status).toBe(400)
  })
  it('a user stays in Simple and cannot switch (403); the admin can', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
    vi.stubEnv('USER_PREFS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'p.json'))
    const { default: put } = await import('../../routes/me/view/PUT')
    const refused = await put(new Request('http://localhost/me/view', { method: 'PUT', headers: { Authorization: 'Bearer p9m_u', 'Content-Type': 'application/json' }, body: '{"view":"advanced"}' }))
    expect(refused.status).toBe(403)
    expect(await (await me(req('p9m_u'))).json()).toMatchObject({ view: 'simple', view_switch: false })
    expect(await (await me(req('admin-secret'))).json()).toMatchObject({ view: 'advanced', view_switch: true })
  })
  it('USER_CONSOLE=advanced: a user may switch, starting in Simple', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
    vi.stubEnv('USER_PREFS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'p.json'))
    vi.stubEnv('USER_CONSOLE', 'advanced')
    try {
      const { default: put } = await import('../../routes/me/view/PUT')
      expect(await (await me(req('p9m_u'))).json()).toMatchObject({ view: 'simple', view_switch: true })
      const set = await put(new Request('http://localhost/me/view', { method: 'PUT', headers: { Authorization: 'Bearer p9m_u', 'Content-Type': 'application/json' }, body: '{"view":"advanced"}' }))
      expect(set.status).toBe(200)
      expect(await (await me(req('p9m_u'))).json()).toMatchObject({ view: 'advanced', view_switch: true })
      vi.stubEnv('USER_CONSOLE', 'true')
      expect(await (await me(req('p9m_u'))).json()).toMatchObject({ view: 'simple', view_switch: false })
    } finally { vi.stubEnv('USER_CONSOLE', '') }
  })
})

describe('GET /me: the address', () => {
  // An agent writes it into the project's .p9m/p9m.env; the plugin's settings are not readable to it
  it("says Purgatorium's own address", async () => {
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com/')
    try {
      expect((await (await me(req('admin-secret'))).json()).url).toBe('https://p9m.example.com')
    } finally { vi.stubEnv('PUBLIC_URL', '') }
  })
})

describe('the light / dark theme', () => {
  it("GET /me says the caller's theme (null: the browser decides); PUT /me/theme sets it for anyone, light, dark or system", async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path')
    vi.stubEnv('USER_PREFS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'p.json'))
    expect((await (await me(req('p9m_u'))).json()).theme).toBeNull()
    const { default: put } = await import('../../routes/me/theme/PUT')
    const set = (theme: unknown) => put(new Request('http://localhost/me/theme', { method: 'PUT', headers: { Authorization: 'Bearer p9m_u', 'Content-Type': 'application/json' }, body: JSON.stringify({ theme }) }))
    expect(await (await set('light')).json()).toEqual({ theme: 'light' })
    expect((await (await me(req('p9m_u'))).json()).theme).toBe('light')
    expect((await set('system')).status).toBe(200)
    expect((await (await me(req('p9m_u'))).json()).theme).toBeNull()
    expect((await set('blue')).status).toBe(400)
  })
})

describe('GET /me server_warnings', () => {
  it("an old docker-compose.yml: the admin is told; a user has no server_warnings", async () => {
    const { setExecutorForTests, executor } = await import('../../services/executor/index')
    const { OLD_COMPOSE_WARNING } = await import('../../services/executor/select')
    const e = executor()
    setExecutorForTests(e, [OLD_COMPOSE_WARNING])
    try {
      expect((await (await me(req('admin-secret'))).json()).server_warnings).toEqual([OLD_COMPOSE_WARNING])
      expect((await (await me(req('p9m_u'))).json())).not.toHaveProperty('server_warnings')
    } finally { setExecutorForTests(null) }
    expect((await (await me(req('admin-secret'))).json()).server_warnings).toEqual([])
  })
})
