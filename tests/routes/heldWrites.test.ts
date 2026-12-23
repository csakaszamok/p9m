import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncResource } from 'node:async_hooks'

/**
 * The web asks who it is before it reads a request's body, and a body can be held open for long. What lasts longer than
 * a sign-in (a token, a key, an approval, a permission) must not come of it once that sign-in is over; nor of an
 * approval given before everyone was signed out.
 */
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('HOST_DOMAIN', 'lvh.me')
vi.stubEnv('USER_CONSOLE', 'advanced')
vi.stubEnv('UI_HOST', 'p9m.lvh.me')

const ANN = 'ann@example.com'
const NAME = 'p9m-shop'
vi.mock('../../services/sandbox', () => ({
  sandboxService: {
    listSandboxStates: vi.fn(async () => []),
    getSandbox: vi.fn(async (_c: unknown, name: string) => { if (name !== NAME) throw new Error('not found'); return { name, owner: ANN, status: 'running' } }),
  },
}))
vi.mock('../../services/sandboxCreate', () => ({ createSandboxRequest: vi.fn(async () => Response.json({ name: 'p9m-new' }, { status: 201 })) }))
vi.mock('../../services/capabilities', () => ({ hasDocker: () => true }))
vi.mock('../../services/dockerAccess', () => ({ dockerAccessState: () => 'ready', dockerHostName: () => 'shop-docker.lvh.me' }))
vi.mock('../../services/agentExport', () => ({ prepareExport: () => (token: string) => [{ path: '.p9m/p9m.env', data: token }] }))
vi.mock('../../services/portainerToken', () => ({ portainerAccess: async () => ({ skipped: 'none' }) }))
vi.mock('../../services/claudeCodeUp', () => ({ claudeCodeUp: vi.fn(async () => {}), errorTail: (e: Error) => e.message }))
vi.mock('../../services/copyConsent', () => ({ copyConsent: () => null, copyHistory: () => [], CONSENT_HOURS: 24 }))
vi.mock('../../services/sandboxSsh', async orig => ({ ...(await orig<object>()), whichSandbox: () => ({ owner: ANN, created: 'c1' }) }))
vi.mock('../../services/projectLink', async orig => ({ ...(await orig<object>()), readDockerKeys: () => ({ ca_cert: '', client_cert: '', client_key: '' }), checkDockerKeys: () => 'ok' }))

const { proofFor, withLogin } = await import('../../services/login/context')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { createSession } = await import('../../services/session')
const { listTokens } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const { listSshKeys } = await import('../../services/sshKeys')
const { _resetSignOuts } = await import('../../services/appAccess/signouts')
const { setExecutorForTests } = await import('../../services/executor')
const { createSandboxRequest } = await import('../../services/sandboxCreate')
const { startDevice, deviceByUserCode, _resetDevices } = await import('../../services/deviceAuth')
const { startSession, sessionById, _resetSessions } = await import('../../services/desktopSessions')
const route = async (file: string) => (await import(path.join(process.cwd(), 'routes', `${file}.ts`))).default as (r: Request) => Promise<Response>
const signOutAll = await route('users/sign-out-all/POST')
const logout = await route('logout/POST')

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa'
const origin = 'http://p9m.lvh.me'
const ops: string[] = []
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

/** A page's request with this session */
const page = (session: string, url: string, body?: BodyInit, type = 'application/json') => new Request(`${origin}${url}`, {
  method: 'POST', headers: { host: 'p9m.lvh.me', origin, cookie: `p9m_session=${session}`, 'content-type': type }, ...(body === undefined ? {} : { body, duplex: 'half' }),
} as RequestInit)
/** At the server: who is asking first, then the route */
const send = (handler: (r: Request) => Promise<Response>, session: string, url: string, body?: BodyInit, type?: string) =>
  withLogin({ session }, () => handler(page(session, url, body, type)))
const FORM = 'application/x-www-form-urlencoded'

const everyoneOut = async () => { expect((await send(signOutAll, createSession('admin', 'admin'), '/users/sign-out-all')).status).toBe(200) }
const signOut = async (session: string) => { expect((await send(logout, session, '/logout')).status).toBe(303) }

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-writes-'))
  // Its sign-outs are of the test before
  vi.stubEnv('LOGIN_DATA_DIR', dir)
  vi.stubEnv('ACCESS_TOKENS_FILE', path.join(dir, 'tokens.json'))
  vi.stubEnv('SSH_KEYS_FILE', path.join(dir, 'keys.json'))
  vi.stubEnv('APP_SIGNOUTS_FILE', path.join(dir, 'signouts.json'))
  _resetSignOuts(); _resetDevices(); _resetSessions()
  ops.length = 0
  vi.mocked(createSandboxRequest).mockClear()
  setExecutorForTests({ call: async (_c: unknown, op: string) => { ops.push(op); return op === 'claudeCode.keys' ? { added: true, count: 1 } : {} } } as never)
})

interface Held { url: string; type?: string; body: string; made: () => unknown; nothing: unknown }
/** What each route is asked for, and what there is of it afterwards */
const ROUTES: Record<string, () => Held> = {
  'tokens/POST': () => ({ url: '/tokens', body: JSON.stringify({ name: 'laptop', expires_in: 'never' }), made: () => listTokens().map(t => t.name), nothing: [] }),
  'sandboxes/[name]/export/POST': () => ({ url: `/sandboxes/${NAME}/export`, body: JSON.stringify({ name: 'agent' }), made: () => listTokens().map(t => t.name), nothing: [] }),
  'ssh-keys/POST': () => ({ url: '/ssh-keys', body: JSON.stringify({ key: KEY }), made: () => listSshKeys(ANN).map(k => k.type), nothing: [] }),
  'activate/POST': () => {
    // A new sandbox: neither it nor the approval is made
    const { user_code } = startDevice()
    return { url: '/activate', type: FORM, body: `code=${user_code}&decision=approve`, made: () => [deviceByUserCode(user_code)?.status, vi.mocked(createSandboxRequest).mock.calls.length], nothing: ['pending', 0] }
  },
  'desktop/choose/POST': () => {
    const { info } = createCreatorToken(ANN)
    const { id } = startSession({ tokenId: info.id, owner: ANN, key: KEY })
    return { url: '/desktop/choose', type: FORM, body: `id=${id}&sandbox=${NAME}`, made: () => [sessionById(id)?.status, listTokens()[0].sandboxes, ops], nothing: ['pending', [], []] }
  },
  'sandboxes/[name]/copy-consent/POST': () => ({ url: `/sandboxes/${NAME}/copy-consent`, type: FORM, body: 'decision=allow', made: () => ops, nothing: [] }),
}

/** The request is there, its body is not; meanwhile; then the body */
async function hold(file: string, held: Held, session: string, meanwhile: () => Promise<void>): Promise<Response> {
  const handler = await route(file)
  let end = () => {}
  const body = new ReadableStream({ start(c) { end = () => { c.enqueue(new TextEncoder().encode(held.body)); c.close() } } })
  const answer = send(handler, session, held.url, body, held.type)
  await wait(20)
  await meanwhile()
  end()
  return answer
}

describe('a request held open while its sign-in ends', () => {
  describe.each(Object.keys(ROUTES))('%s', file => {
    it('nothing happens meanwhile: it does its work', async () => {
      const held = ROUTES[file]()
      const res = await hold(file, held, createSession(ANN, 'user'), async () => {})
      expect([200, 201]).toContain(res.status)
      expect(held.made()).not.toEqual(held.nothing)
    })
    it('everyone is signed out: nothing is made', async () => {
      const held = ROUTES[file]()
      const res = await hold(file, held, createSession(ANN, 'user'), everyoneOut)
      expect([401, 303]).toContain(res.status)
      expect(held.made()).toEqual(held.nothing)
    })
    it('its user signs out in that browser: nothing is made', async () => {
      const held = ROUTES[file]()
      const session = createSession(ANN, 'user')
      const res = await hold(file, held, session, () => signOut(session))
      expect([401, 303]).toContain(res.status)
      expect(held.made()).toEqual(held.nothing)
    })
    it('its user signs out in another browser: it does its work', async () => {
      const held = ROUTES[file]()
      const res = await hold(file, held, createSession(ANN, 'user'), () => signOut(createSession(ANN, 'user')))
      expect([200, 201]).toContain(res.status)
      expect(held.made()).not.toEqual(held.nothing)
    })
  })

  it('everyone is signed out while the approval makes its sandbox: no approval', async () => {
    const { user_code } = startDevice()
    vi.mocked(createSandboxRequest).mockImplementationOnce(async () => { await everyoneOut(); return Response.json({ name: 'p9m-new' }, { status: 201 }) })
    const res = await send(await route('activate/POST'), createSession(ANN, 'user'), '/activate', `code=${user_code}&decision=approve`, FORM)
    expect([res.status, res.headers.get('location')]).toEqual([303, '/login'])
    expect(deviceByUserCode(user_code)?.status).toBe('pending')
  })
})

describe('a proof made while its browser signs out', () => {
  it('counts no longer once that is done', async () => {
    const usual = { ...login(), proveNow: proverForTests()! }
    const session = createSession(ANN, 'user')
    const p = { sub: ANN, role: 'user', via: 'session' } as const
    let between!: () => Promise<void>
    setLoginForTests({ ...usual, call: (async (op: string, a: never) => { if (op === 'signOut') { await wait(5); await between(); await wait(5) } return usual.call(op as never, a) }) as never })
    try {
      await withLogin({ session }, async () => {
        // Not in the sign-out's own request: this one's
        between = AsyncResource.bind(async () => { expect(await proofFor(p)).toBeTruthy() })
        await signOut(session)
        await expect(proofFor(p)).rejects.toMatchObject({ status: 401 })
      })
    } finally { setLoginForTests(usual) }
  })
})

describe('an approval given before everyone was signed out', () => {
  /** Approved in the browser: the two codes the program has then */
  async function approved(req: Parameters<typeof startDevice>[0]) {
    const d = startDevice(req)
    const html = await (await send(await route('activate/POST'), createSession(ANN, 'user'), '/activate', `code=${d.user_code}&decision=approve`, FORM)).text()
    return { device_code: d.device_code, code: /data-confirm>([A-Z-]{9})</.exec(html)![1] }
  }
  const collect = async (body: object) => withLogin({}, async () => (await route('device/token/POST'))(new Request(`${origin}/device/token`, { method: 'POST', body: JSON.stringify(body) })))
  const download = async (url: string) => withLogin({}, async () => (await route('project-dir/[token]/GET'))(new Request(url)))

  it('/device/token gives the desktop app no token', async () => {
    const codes = await approved({ desktop: true })
    await everyoneOut()
    expect((await collect(codes)).status).toBe(410)
    expect(listTokens()).toEqual([])
  })
  it('/project-dir/:token makes none for a link that was out already, nor for one collected after it', async () => {
    const codes = await approved({ sandbox: 'shop' })
    const later = await approved({ sandbox: 'shop' })
    const { url } = await (await collect(codes)).json()
    await everyoneOut()
    expect((await download(url)).status).toBe(410)
    const link = await collect(later)
    if (link.status === 200) expect((await download((await link.json()).url)).status).toBe(410)
    expect(listTokens()).toEqual([])
  })
  it('without it: both give their token', async () => {
    expect((await collect(await approved({ desktop: true }))).status).toBe(200)
    const { url } = await (await collect(await approved({ sandbox: 'shop' }))).json()
    expect((await download(url)).status).toBe(200)
    expect(listTokens().map(t => [t.kind, t.sandbox])).toEqual([['creator', null], [null, NAME]])
  })
})
