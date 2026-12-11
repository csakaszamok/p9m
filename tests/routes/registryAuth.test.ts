import { describe, it, expect, vi, beforeEach } from 'vitest'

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
