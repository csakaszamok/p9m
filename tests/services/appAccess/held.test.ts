import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HostAccess } from '../../../services/appAccess/hosts'
import type { Principal } from '../../../services/principal'

/**
 * A request can wait long between the login service's word on who it is and its own end (an open body, a slow lookup).
 * "Sign everyone out" in between must end the app sign-in it gets too.
 */
const SHOP = 'shop.lvh.me', ANN = 'ann@example.com'
const shop: HostAccess = { sandbox: 'p9m-shop', owner: ANN, access: 'owner' }
vi.mock('../../../services/access', async orig => ({ ...(await orig<object>()), getOwnedSandbox: async (_p: Principal, name: string) => ({ name, owner: ANN }) }))
vi.mock('../../../services/appAccess/hosts', async orig => ({ ...(await orig<object>()), accessOfHost: async () => shop }))

const { startResponse } = await import('../../../services/appAccess/start')
const { hubStartResponse } = await import('../../../services/hub/appStart')
const appTicket = (await import('../../../routes/sandboxes/[name]/app-ticket/POST')).default
const { decide } = await import('../../../services/appAccess/decide')
const { _resetSign } = await import('../../../services/appAccess/sign')
const { recordSignOutAll, _resetSignOuts } = await import('../../../services/appAccess/signouts')
const { createHubSession, createSession } = await import('../../../services/session')
const { createToken } = await import('../../../services/tokens')
const { withLogin } = await import('../../../services/login/context')
const { login, proverForTests, setLoginForTests } = await import('../../../services/login/index')

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms)
/** What happens while the request is held, and whether its ticket then opens the app */
const cases: Array<[string, () => void, boolean]> = [
  ['nothing: it opens the app', () => wait(2000), true],
  ['everyone signed out: refused', () => { wait(1000); recordSignOutAll(Date.now()); wait(1000) }, false],
  ['longer than a ticket lives: refused', () => wait(61_000), false],
]
async function opens(landing: string, a: HostAccess = shop): Promise<boolean> {
  const u = new URL(landing)
  expect([u.pathname, u.searchParams.has('ticket')]).toEqual(['/__p9m/auth', true])
  const r = await decide({ host: SHOP, proto: 'http', uri: `${u.pathname}${u.search}`, cookie: '' }, { access: async () => a })
  return 'Set-Cookie' in r.headers
}

let usual: Parameters<typeof setLoginForTests>[0]
beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'))
  vi.stubEnv('SESSION_SECRET', 'test-secret')
  vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
  vi.stubEnv('HOST_DOMAIN', 'lvh.me')
  vi.stubEnv('HUB_ENABLED', 'true')
  vi.stubEnv('HUB_ALLOWED_DOMAINS', 'example.com')
  vi.stubEnv('APP_ACCESS_KEY_FILE', path.join(dir, 'key'))
  vi.stubEnv('APP_SIGNOUTS_FILE', path.join(dir, 'signouts.json'))
  _resetSign(); _resetSignOuts()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  usual = { ...login(), proveNow: proverForTests()! }
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setLoginForTests(usual) })

describe('an app sign-in for a request held meanwhile', () => {
  it.each(cases)('/auth/app/start, %s', async (_name, meanwhile, ok) => {
    const session = createSession(ANN, 'user')
    const req = new Request(`http://p9m.lvh.me/auth/app/start?rd=${encodeURIComponent(`http://${SHOP}/`)}`, { headers: { host: 'p9m.lvh.me', cookie: `p9m_session=${session}` } })
    const r = await withLogin({ session }, () => startResponse(req, { certificate: async () => ({ required: false, owner: null, sandbox: null }), access: async () => { meanwhile(); return shop } }))
    expect(await opens(r.headers.get('location')!)).toBe(ok)
  })

  it.each(cases)('POST /sandboxes/:name/app-ticket, %s', async (_name, meanwhile, ok) => {
    const authorization = `Bearer ${createToken(ANN, 'laptop', '30d').token}`
    let end = () => {}
    const body = new ReadableStream({ start(c) { end = () => { c.enqueue(new TextEncoder().encode(JSON.stringify({ app: SHOP }))); c.close() } } })
    const req = new Request('http://p9m.lvh.me/sandboxes/p9m-shop/app-ticket', { method: 'POST', headers: { host: 'p9m.lvh.me', authorization }, body, duplex: 'half' } as RequestInit)
    const answer = withLogin({ authorization }, () => appTicket(req))
    await new Promise(r => setTimeout(r, 20))
    meanwhile()
    end()
    const r = await answer
    expect(r.status).toBe(200)
    expect(await opens((await r.json()).url)).toBe(ok)
  })

  it.each(cases)("the Hub's /auth/app/start, %s", async (_name, meanwhile, ok) => {
    const invited: HostAccess = { ...shop, access: 'invited', allow: ['vic@example.com'] }
    const req = new Request(`http://hub.lvh.me/auth/app/start?rd=${encodeURIComponent(`http://${SHOP}/`)}`, { headers: { host: 'hub.lvh.me', cookie: `p9m_hub=${createHubSession('vic@example.com', null)}` } })
    // The answer is on its way while it happens. The Hub session's own check against the dates passes only without a sign-out
    setLoginForTests({ ...usual!, call: (async (op: string, a: never) => { const said = await usual!.call(op as never, a); meanwhile(); return said }) as never })
    const r = await hubStartResponse(req, { access: async () => invited })
    const to = r.headers.get('location')!
    expect(to === '/login' ? false : await opens(to, invited)).toBe(ok)
  })
})
