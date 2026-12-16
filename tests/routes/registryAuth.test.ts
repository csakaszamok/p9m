import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { tempAuditLog } from '../helpers/auditLog'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_scoped' ? { owner: 'alice', sandbox: 'p9m-shop' } : t === 'p9m_alice' ? { owner: 'alice', sandbox: null, creator: null } : t === 'p9m_creator' ? { owner: 'alice', sandbox: null, creator: ['p9m-mine'] } : null) }))
vi.mock('../../services/registryScans', () => ({ publicPullAllowed: vi.fn(async (r: string) => r !== 'shop/unscanned') }))
vi.mock('../../services/sandbox', () => ({ sandboxService: { listSandboxStates: vi.fn(async () => [{ name: 'p9m-shop', owner: 'alice' }]) } }))
vi.mock('../../services/registryAuth', async orig => ({ ...(await orig<object>()), verifyPassword: vi.fn(async (pw: string) => pw === 'regpw') }))
vi.mock('../../services/registryPasswords', () => ({ registryHashOf: vi.fn((user: string) => (user === 'shop' ? 'salt:hash' : null)) }))
const { default: get } = await import('../../routes/v2/auth/GET')
const payload = async (res: Response) => JSON.parse(Buffer.from((await res.json()).token.split('.')[1], 'base64url').toString())
const req = (scope: string, auth?: string) => new Request(`http://localhost/v2/auth?service=registry.lvh.me&scope=${encodeURIComponent(scope)}`, { headers: auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {} })

beforeEach(() => { vi.stubEnv('REGISTRY_PUBLIC_PULL', 'true') })

describe('GET /v2/auth', () => {
  it.each([undefined, '', 'false', 'yes'])('anonymous pulls nothing unless REGISTRY_PUBLIC_PULL is true (%s)', async v => {
    vi.stubEnv('REGISTRY_PUBLIC_PULL', v)
    expect((await payload(await get(req('repository:shop/todo:pull')))).access).toEqual([])
    // The owner still does
    expect((await payload(await get(req('repository:shop/todo:pull', 'alice:p9m_alice')))).access).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['pull'] }])
  })
  it('a scoped p9m token pushes its sandbox\'s repos, whatever the user name', async () => {
    expect((await payload(await get(req('repository:shop/todo:pull,push', 'whatever:p9m_scoped')))).access).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['pull', 'push'] }])
  })
  it('a personal token pushes the owner\'s sandboxes\' repos', async () => {
    expect((await payload(await get(req('repository:shop/todo:push', 'alice:p9m_alice')))).access).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['push'] }])
  })
  it('the registry password still works', async () => {
    expect((await payload(await get(req('repository:shop/todo:push', 'shop:regpw')))).access).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['push'] }])
  })
  it('anonymous gets a pull-only token; a wrong password or token is 401', async () => {
    expect((await payload(await get(req('repository:shop/todo:pull,push')))).access).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['pull'] }])
    expect((await get(req('repository:shop/todo:pull', 'shop:wrong'))).status).toBe(401)
    expect((await get(req('repository:shop/todo:pull', 'x:p9m_unknown'))).status).toBe(401)
    // a creator token is no registry credential (it would pass as the owner)
    expect((await get(req('repository:shop/todo:pull', 'x:p9m_creator'))).status).toBe(401)
  })
})

describe('GET /v2/auth, review fixes', () => {
  it('anonymous pull is refused for a repo the registry has versions of that were never scanned', async () => {
    expect((await payload(await get(req('repository:shop/unscanned:pull')))).access).toEqual([])
  })
})

describe('GET /v2/auth, the audit log', () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => { log = tempAuditLog() })
  afterEach(() => log.close())

  it('a pull-only token: nothing', async () => {
    await get(req('repository:shop/todo:pull', 'alice:p9m_alice'))
    await get(req('repository:shop/todo:pull'))
    expect(await log.events()).toEqual([])
  })

  it('a token with push rights: registry.push_token with the repository, the token\'s owner as actor', async () => {
    await get(req('repository:shop/todo:pull,push', 'alice:p9m_alice'))
    const evs = await log.events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ action: 'registry.push_token', outcome: 'ok', status: 200, actor: { sub: 'alice', via: 'token' }, detail: { repository: 'shop/todo' } })
    expect(await log.text()).not.toContain('p9m_alice')
  })

  it('the registry password: via registry-password, the sandbox\'s owner', async () => {
    const dir = path.join(process.env.SANDBOXES_DIR!, 'alice', 'p9m-shop')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: alice@example.com\n')
    try {
      await get(req('repository:shop/todo:push', 'shop:regpw'))
      const [ev] = await log.events()
      expect(ev).toMatchObject({ action: 'registry.push_token', actor: { sub: 'alice@example.com', via: 'registry-password' }, detail: { repository: 'shop/todo' } })
      expect(await log.text()).not.toContain('regpw')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('a refused login with a user name that is no registry user: anonymous, nothing typed recorded', async () => {
    expect((await get(req('repository:shop/todo:pull', 'p9m_SECRETTOKEN:'))).status).toBe(401)
    expect((await get(req('repository:shop/todo:pull', 'p9m_SECRETTOKEN:p9m_unknown'))).status).toBe(401)
    const evs = await log.events()
    expect(evs.map(e => [e.action, e.outcome, e.actor])).toEqual([
      ['registry.login', 'denied', { sub: 'anonymous' }],
      ['registry.login', 'denied', { sub: 'anonymous' }],
    ])
    expect(await log.text()).not.toContain('SECRETTOKEN')
  })

  it('a bad password: registry.login denied, the password nowhere', async () => {
    expect((await get(req('repository:shop/todo:pull', 'shop:wrong-secret'))).status).toBe(401)
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'registry.login', outcome: 'denied', status: 401, actor: { sub: 'shop', via: 'registry-password' } })
    expect(await log.text()).not.toContain('wrong-secret')
  })

  it('refused logins are limited: 30 per address in 10 minutes, the rest counted', async () => {
    for (let i = 0; i < 35; i++) expect((await get(req('repository:shop/todo:pull', 'shop:wrong'))).status).toBe(401)
    const evs = await log.events()
    expect(evs.filter(e => e.action === 'registry.login')).toHaveLength(30)
  })
})
