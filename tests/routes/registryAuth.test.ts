import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import path from 'path'
import { tempAuditLog } from '../helpers/auditLog'
import type { RegistryUsage } from '../../services/executor/ops'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../services/tokens', () => ({ resolveToken: vi.fn((t: string) => t === 'p9m_scoped' ? { owner: 'alice', sandbox: 'p9m-shop' } : t === 'p9m_alice' ? { owner: 'alice', sandbox: null, creator: null } : t === 'p9m_creator' ? { owner: 'alice', sandbox: null, creator: ['p9m-mine'] } : null) }))
vi.mock('../../services/registryScans', () => ({ publicPullAllowed: vi.fn(async (r: string) => r !== 'shop/unscanned') }))
vi.mock('../../services/passwordHash', () => ({ verifyPassword: vi.fn(async (pw: string, stored: string) => pw === 'regpw' && stored === 'salt:hash') }))
vi.mock('../../services/registryPasswords', () => ({ registryHashOf: vi.fn((user: string) => (user === 'shop' ? 'salt:hash' : null)) }))
const { default: get } = await import('../../routes/v2/auth/GET')
const { checked } = await import('../../services/executor/checks')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
const { createRegistryToken } = await import('../../services/executor/registryToken')
const { setExecutorForTests } = await import('../../services/executor/index')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { CallRefused } = await import('../../services/login/ops')
const { withLogin } = await import('../../services/login/context')
/** The setup's login service, to put back after a test with another */
let tests: Parameters<typeof setLoginForTests>[0]
beforeAll(() => { tests = { ...login(), proveNow: proverForTests()! } })
const payload = async (res: Response) => JSON.parse(Buffer.from((await res.json()).token.split('.')[1], 'base64url').toString())
const req = (scope: string, auth?: string) => new Request(`http://localhost/v2/auth?service=registry.lvh.me&scope=${encodeURIComponent(scope)}`, { headers: auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {} })

/** Alice's shop, as p9m-executor finds it */
const SHOP = path.join(process.env.SANDBOXES_DIR!, 'alice', 'p9m-shop')
const GB = 1024 ** 3
/** What Alice's shop has in the registry */
let usage: RegistryUsage | null
/** What the web asked the executor for */
let asked: Array<{ caller: { role: string }; args: Record<string, unknown> }> = []
beforeEach(() => {
  vi.stubEnv('REGISTRY_PUBLIC_PULL', 'true')
  fs.mkdirSync(SHOP, { recursive: true })
  fs.writeFileSync(path.join(SHOP, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: alice\n')
  asked = []
  // One for each test: it counts the wrong passwords
  usage = { used: 0, loose: 0, limit: 10 * GB, full: null }
  const handler = createRegistryToken({ usage: async () => usage })
  setExecutorForTests(checked(createInProcessExecutor({ 'registry.token': (caller, args) => { asked.push({ caller, args }); return handler(caller, args) } })))
})
afterEach(() => { setExecutorForTests(null); fs.rmSync(SHOP, { recursive: true, force: true }) })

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

describe('GET /v2/auth and the login service', () => {
  const scope = 'repository:shop/todo:pull,push'
  it('docker login: the admin token, a personal, a scoped and a creator token (refused), a registry password', async () => {
    const who = async (login: string) => { const res = await get(req(scope, login)); return res.status === 200 ? (await payload(res)).sub : res.status }
    expect(await who('x:admin-secret')).toBe('admin')
    expect(await who('x:p9m_alice')).toBe('alice')
    expect(await who('x:p9m_scoped')).toBe('shop')
    expect(await who('x:p9m_creator')).toBe(401)
    expect(await who('shop:regpw')).toBe('shop')
    expect(await who('x:regpw')).toBe(401)
  })

  it('down: the registry password works; a token, the admin token or a wrong password is no refusal but LoginDownError', async () => {
    const calls: unknown[] = []
    setLoginForTests({ call: async (_op, a) => { calls.push(a); throw new LoginDownError() } })
    try {
      await withLogin({}, async () => {
        expect((await payload(await get(req(scope, 'shop:regpw')))).sub).toBe('shop')
        expect((await get(req(scope))).status).toBe(200)
        for (const login of ['x:p9m_alice', 'x:admin-secret', 'shop:wrong']) await expect(get(req(scope, login)), login).rejects.toBeInstanceOf(LoginDownError)
      })
      expect(calls[0]).toEqual({ authorization: 'Bearer regpw', bare: true })
      expect(calls).toHaveLength(4)
    } finally { setLoginForTests(tests) }
  })

  it('broken in another way: the same, and that error goes on', async () => {
    setLoginForTests({ call: async () => { throw new Error('p9m-login: prove failed (500)') } })
    try {
      await withLogin({}, async () => {
        expect((await payload(await get(req(scope, 'shop:regpw')))).sub).toBe('shop')
        for (const login of ['x:p9m_alice', 'x:admin-secret', 'shop:wrong']) await expect(get(req(scope, login)), login).rejects.toThrow('prove failed (500)')
      })
    } finally { setLoginForTests(tests) }
  })

  it('a password too long for the login service: tried as a registry password, then 401', async () => {
    setLoginForTests({ call: async () => { throw new CallRefused('authorization: too long') } })
    try {
      await withLogin({}, async () => { expect((await get(req(scope, `shop:${'x'.repeat(20_000)}`))).status).toBe(401) })
    } finally { setLoginForTests(tests) }
  })
})

describe('GET /v2/auth for a sandbox whose images take all they may', () => {
  const says = async (scope: string) => { const res = await get(req(scope, 'shop:regpw')); return [res.status, (await res.json()).errors] }
  it('a push: 413, and a message that Docker shows; a pull and a login go on', async () => {
    usage = { used: 10.5 * GB, loose: 0, limit: 10 * GB, full: 'images' }
    expect(await says('repository:shop/todo:pull,push')).toEqual([413, [{ code: 'DENIED', message: 'the images of shop take 10.5 GB of the registry, and 10 GB is the most they may (SANDBOX_REGISTRY): delete versions you do not need, then push again' }]])
    expect((await get(req('repository:shop/todo:pull', 'shop:regpw'))).status).toBe(200)
    expect((await get(req('', 'shop:regpw'))).status).toBe(200)
  })
  it('too much deleted since the last cleaning', async () => {
    usage = { used: 1 * GB, loose: 19 * GB, limit: 10 * GB, full: 'loose' }
    expect(await says('repository:shop/todo:push')).toEqual([413, [{ code: 'DENIED', message: 'shop has too much in the registry that is in none of its images any more (19 GB, deleted, replaced or never finished): the weekly cleaning takes it, push again after that' }]])
  })
})

describe('GET /v2/auth while what the sandbox has is still being counted', () => {
  it('asks again until it is known', async () => {
    const known = usage
    usage = null
    const answer = get(req('repository:shop/todo:push', 'shop:regpw'))
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    usage = known
    expect((await answer).status).toBe(200)
    expect(asked).toHaveLength(2)
  })
  it('for ten seconds: then a 503 with a message', async () => {
    usage = null
    const real = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => real() + (asked.length ? 11_000 : 0))
    try {
      const res = await get(req('repository:shop/todo:push', 'shop:regpw'))
      expect([res.status, (await res.json()).errors[0].message]).toEqual([503, 'what shop has in the registry is still being counted: push again in a minute'])
    } finally { vi.mocked(Date.now).mockRestore() }
  })
})

describe('GET /v2/auth: what the web passes on', () => {
  const bothOf = async (scope: string, login?: string) => (await payload(await get(req(scope, login)))).access
  it('never a delete, also for the admin and an owner: only the console deletes', async () => {
    for (const login of ['x:admin-secret', 'x:p9m_alice', 'shop:regpw', undefined]) {
      expect(await bothOf('repository:shop/todo:pull,push,delete,*', login)).toEqual([{ type: 'repository', name: 'shop/todo', actions: login ? ['pull', 'push'] : ['pull'] }])
    }
    expect(JSON.stringify(asked)).not.toMatch(/delete|\*/)
  })
  it('for nobody signed in: a pull of the public ones, as the task registry; the others are not asked for', async () => {
    await get(req('repository:shop/todo:pull,push repository:shop/unscanned:pull registry:catalog:*'))
    expect(asked).toEqual([{ caller: expect.objectContaining({ role: 'system', task: 'registry' }), args: { want: [{ repo: 'shop/todo', actions: ['pull'] }] } }])
  })
  it('the catalog: the admin only', async () => {
    expect(await bothOf('registry:catalog:*', 'x:admin-secret')).toEqual([{ type: 'registry', name: 'catalog', actions: ['*'] }])
    for (const login of ['x:p9m_alice', 'shop:regpw', undefined]) expect(await bothOf('registry:catalog:*', login)).toEqual([])
  })
  it('two scopes of one repository are one; what is no repository is left out; more than twenty are refused', async () => {
    expect(await bothOf('repository:shop/todo:pull repository:shop/todo:push repository:shop/../x:push repository:Shop/x:push repository:shop repository registry :', 'x:p9m_alice')).toEqual([{ type: 'repository', name: 'shop/todo', actions: ['pull', 'push'] }])
    expect((await get(req(Array.from({ length: 21 }, (_, i) => `repository:shop/a${i}:pull`).join(' '), 'x:p9m_alice'))).status).toBe(400)
  })
  it('an audience of the caller\'s own is not taken: the token is for this server\'s registry', async () => {
    const res = await get(new Request('http://localhost/v2/auth?service=registry.elsewhere.example&scope=repository:shop/todo:pull'))
    expect((await payload(res)).aud).toBe(`registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`)
  })
  it('ten wrong passwords: 429 with when to come back; one that was right before still pushes, and a token too', async () => {
    expect((await get(req('repository:shop/todo:push', 'shop:regpw'))).status).toBe(200)
    for (let i = 0; i < 10; i++) expect((await get(req('repository:shop/todo:push', `shop:no${i}`))).status).toBe(401)
    const res = await get(req('repository:shop/todo:push', 'shop:no'))
    expect([res.status, res.headers.get('retry-after')]).toEqual([429, '60'])
    expect(await res.json()).toMatchObject({ errors: [{ code: 'TOOMANYREQUESTS' }] })
    for (const login of ['shop:regpw', 'shop:p9m_alice']) expect((await get(req('repository:shop/todo:push', login))).status).toBe(200)
  })
  it('gives its signal on: a client that goes away frees the place of its check', async () => {
    const signals: unknown[] = []
    setExecutorForTests({ call: async (_c: unknown, _op: unknown, _a: unknown, o?: { signal?: AbortSignal }) => { signals.push(o?.signal); return { refused: 'password' } } } as never)
    for (const login of ['shop:no', 'x:p9m_alice', undefined]) {
      const r = req('repository:shop/todo:push', login)
      await get(r)
      expect(signals.at(-1)).toBe(r.signal)
    }
  })
  it('what cannot be a password is refused without the executor', async () => {
    for (const login of ['Shop:x', 'a b:x', `shop:${'x'.repeat(201)}`, 'shop:a\u0000b']) expect((await get(req('repository:shop/todo:pull', login))).status).toBe(401)
    expect(asked).toEqual([])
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

  it('a push refused because the sandbox is full: registry.push_token, failed', async () => {
    usage = { used: 10 * GB, loose: 0, limit: 10 * GB, full: 'images' }
    await get(req('repository:shop/todo:pull,push', 'alice:p9m_alice'))
    await get(req('repository:shop/todo:pull,push', 'shop:regpw'))
    expect((await log.events()).map(e => [e.action, e.outcome, e.status, e.actor.sub, e.actor.via, e.detail])).toEqual([
      ['registry.push_token', 'failed', 413, 'alice', 'token', { repository: 'shop/todo' }],
      ['registry.push_token', 'failed', 413, 'alice', 'registry-password', { repository: 'shop/todo' }],
    ])
  })
  it('a token with push rights: registry.push_token with the repository, the token\'s owner as actor', async () => {
    await get(req('repository:shop/todo:pull,push', 'alice:p9m_alice'))
    const evs = await log.events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ action: 'registry.push_token', outcome: 'ok', status: 200, actor: { sub: 'alice', via: 'token' }, detail: { repository: 'shop/todo' } })
    expect(await log.text()).not.toContain('p9m_alice')
  })

  it('the registry password: via registry-password, the sandbox\'s owner', async () => {
    await get(req('repository:shop/todo:push', 'shop:regpw'))
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'registry.push_token', actor: { sub: 'alice', via: 'registry-password', scope: 'p9m-shop' }, detail: { repository: 'shop/todo' } })
    expect(await log.text()).not.toContain('regpw')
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
    for (let i = 0; i < 35; i++) expect((await get(req('repository:shop/todo:pull', 'shop:wrong'))).status).toBe(i < 10 ? 401 : 429)
    const evs = await log.events()
    expect(evs.filter(e => e.action === 'registry.login')).toHaveLength(30)
  })
})
