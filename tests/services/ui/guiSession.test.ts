import { describe, it, expect, vi, afterEach } from 'vitest'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'https://console.p9m.dev')
vi.stubEnv('UI_HOST', 'console.p9m.dev')

const { createSession } = await import('../../../services/session')
const { guiSession } = await import('../../../services/ui/headlessPage')

const at = (host: string, path: string, role?: 'user' | 'admin') =>
  guiSession(new Request(`http://localhost${path}`, { headers: { host, ...(role ? { cookie: `__Host-p9m_session=${createSession(role === 'admin' ? 'admin' : 'bob@example.com', role)}` } : {}) } }))
const location = (r: unknown) => r instanceof Response ? r.headers.get('location') : null

afterEach(() => { vi.stubEnv('USER_HOST', 'off'); vi.stubEnv('USER_CONSOLE', '') })

describe('guiSession', () => {
  it('without USER_HOST: the admin\'s session, a user\'s page, sign-in for nobody', async () => {
    expect((await at('console.p9m.dev', '/overview', 'admin'))).toMatchObject({ role: 'admin' })
    const page = (await at('console.p9m.dev', '/', 'user')) as Response
    expect(await page.text()).toContain('/p9m:init https://console.p9m.dev')
    expect(location((await at('console.p9m.dev', '/')))).toBe('/login')
  })
  it('with USER_HOST: the admin\'s pages on UI_HOST, the users\' page on USER_HOST, each sent to its own', async () => {
    vi.stubEnv('USER_HOST', 'sbx.p9m.dev')
    expect((await at('console.p9m.dev', '/overview', 'admin'))).toMatchObject({ role: 'admin' })
    expect(location((await at('sbx.p9m.dev', '/overview?x=1', 'admin')))).toBe('https://console.p9m.dev/overview?x=1')
    expect(location((await at('console.p9m.dev', '/', 'user')))).toBe('https://sbx.p9m.dev/')
    const page = (await at('sbx.p9m.dev', '/', 'user')) as Response
    const html = await page.text()
    expect(html).toContain('/p9m:init https://sbx.p9m.dev')
    expect(html).not.toContain('console.p9m.dev')
    expect(html).toContain('there is nothing more to do here')
  })
  it("USER_CONSOLE: a user gets the sandbox list and their certificates on UI_HOST, and is sent there from its other pages; USER_HOST stays", async () => {
    vi.stubEnv('USER_HOST', 'sbx.p9m.dev')
    vi.stubEnv('USER_CONSOLE', 'true')
    for (const p of ['/', '/archived', '/settings/certificates']) expect((await at('console.p9m.dev', p, 'user')), p).toMatchObject({ role: 'user', sub: 'bob@example.com' })
    for (const p of ['/overview', '/admin', '/settings/tokens', '/settings/ssh-keys', '/settings/audit', '/sandboxes/p9m-shop/logs']) {
      expect(location((await at('console.p9m.dev', p, 'user'))), p).toBe('/')
    }
    expect(await ((await at('sbx.p9m.dev', '/', 'user')) as Response).text()).toContain('/p9m:init https://sbx.p9m.dev')
    expect(location((await at('sbx.p9m.dev', '/', 'admin')))).toBe('https://console.p9m.dev/')
  })
  it("USER_CONSOLE=advanced: also the Advanced view's pages a user's token reaches the API of; the admin's stay the admin's", async () => {
    vi.stubEnv('USER_HOST', 'sbx.p9m.dev')
    vi.stubEnv('USER_CONSOLE', 'advanced')
    for (const p of ['/', '/archived', '/overview', '/settings/tokens', '/settings/ssh-keys', '/settings/certificates', '/sandboxes/p9m-shop/logs']) {
      expect((await at('console.p9m.dev', p, 'user')), p).toMatchObject({ role: 'user', sub: 'bob@example.com' })
    }
    for (const p of ['/admin', '/settings/audit', '/settings/egress', '/sandboxes/p9m-shop/logs/x', '/settings/tokens/x']) {
      expect(location((await at('console.p9m.dev', p, 'user'))), p).toBe('/')
    }
    // The users' own address is as with true: it says where the console is
    const own = await ((await at('sbx.p9m.dev', '/settings/tokens', 'user')) as Response).text()
    expect(own).toContain('/p9m:init https://sbx.p9m.dev')
    expect(own).toContain('<a href="https://console.p9m.dev/">the console</a>')
    expect(own).not.toContain('nothing more to do here')
  })
})
