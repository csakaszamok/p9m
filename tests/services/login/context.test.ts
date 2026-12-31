import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('APP_SIGNOUTS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'context-out-')), 's.json'))
const SANDBOXES = [
  { name: 'p9m-mine', owner: 'root@example.com', status: 'running' },
  { name: 'p9m-other', owner: 'bob@example.com', status: 'running' },
]
vi.mock('../../../services/sandbox', () => ({ sandboxService: { listSandboxStates: vi.fn(async () => SANDBOXES), listSandboxes: vi.fn(async () => SANDBOXES) } }))
vi.mock('../../../services/capabilities', async orig => ({ ...(await orig<object>()), hasDocker: () => true }))
vi.mock('../../../services/desktopSessions', async orig => ({ ...(await orig<object>()), sessionById: () => ({ id: 'd1', owner: 'root@example.com', status: 'pending' }) }))
vi.mock('../../../services/wake', async orig => ({ ...(await orig<object>()), movedAppHost: () => null, wakeByHost: vi.fn(async () => ({ result: 'started', name: 'p9m-mine', from: 'asleep' })) }))
vi.mock('../../../services/appAccess/decide', async orig => ({ ...(await orig<object>()), decide: vi.fn(async () => ({ status: 200, headers: { Cookie: '', 'X-P9m-User': '' } })) }))

import { _resetSignOuts, recordSignOut, recordSignOutAll } from '../../../services/appAccess/signouts'
import type { Principal } from '../../../services/principal'
import type { LoginOps } from '../../../services/login/ops'
import { CallRefused } from '../../../services/login/ops'
import { ExecutorError } from '../../../services/executor/errors'
import { LoginDownError } from '../../../services/login/client'
import { newTestRound, setLoginForTests } from '../../../services/login/index'
import { askedFor, askedOf, keepProof, proofFor, proveAlso, provedOf, renewSession, renewedCookie, staleProofs, whileAllowed, withLogin } from '../../../services/login/context'
import { getPrincipal } from '../../../services/principal'
import { pageSession } from '../../../services/ui/layout'
import { mcpCaller } from '../../../services/mcp'
import { whyUnauthorized, withLogin as asking } from '../../../services/login/context'
import { bodyLimit, DEFAULT_BODY_MAX } from '../../../services/bodyLimit'
import { answerWith } from '../../../services/webAnswer'
import { readBody } from '../../../services/http'

type In = LoginOps['prove']['in']
type Out = LoginOps['prove']['out']

/** Knows sessions and tokens by their text; counts what is asked. Each proof is another text */
function fakeLogin() {
  const who = new Map<string, Principal>()
  const asked: In[] = []
  const f = {
    who, asked,
    fail: null as Error | null,
    /** Holds every answer back until it settles */
    gate: null as Promise<void> | null,
    call: vi.fn(async (op: string, a: unknown) => {
      if (op === 'info') return { oidc: false, provider: '', adminLogin: false, idleTimeout: 1800 }
      if (op !== 'prove') throw new Error(`not in this test: ${op}`)
      const q = a as In
      asked.push(q)
      const n = asked.length
      if (f.gate) await f.gate
      if (f.fail) throw f.fail
      const principal = who.get(q.authorization?.startsWith('Bearer ') ? q.authorization.slice(7) : q.session ?? '')
      if (!principal) return { signedIn: false } satisfies Out
      const session = principal.via === 'session' ? { session: { ...(q.renew ? { value: `${q.session}-renewed` } : {}), exp: Math.floor(Date.now() / 1000) + 3600, idleLeft: q.renew ? 1800 : 600 } } : {}
      return { signedIn: true, proof: `proof-${n}`, principal: { ...principal }, ...session } satisfies Out
    }),
  }
  return f
}
let fake: ReturnType<typeof fakeLogin>
const user = (sub: string, more: Partial<Principal> = {}): Principal => ({ sub, role: 'user', via: 'token', tokenId: `id-${sub}`, ...more })
beforeEach(() => {
  fake = fakeLogin()
  fake.who.set('s', { sub: 'admin', role: 'admin', via: 'session' })
  fake.who.set('p9m_a', user('alice@example.com'))
  fake.who.set('p9m_b', user('bob@example.com'))
  setLoginForTests(fake as never)
})
afterEach(() => { vi.useRealTimers() })

it('a program without a certificate, where one is needed, hears that; nobody else does', async () => {
  const call = vi.fn(async () => ({ signedIn: false, needs: 'certificate' }))
  setLoginForTests({ call } as never)
  expect(await asking({ authorization: 'Bearer x', from: 'p9m-shop' }, async () => whyUnauthorized())).toContain('client certificate')
  expect(call).toHaveBeenCalledWith('prove', { authorization: 'Bearer x', from: 'p9m-shop' })
  call.mockResolvedValue({ signedIn: false, needs: 'same user' })
  expect(await asking({ authorization: 'Bearer x' }, async () => whyUnauthorized())).toContain('is of another user, or the token does not work')
  call.mockResolvedValue({ signedIn: false, needs: 'same sandbox' })
  expect(await asking({ authorization: 'Bearer x' }, async () => whyUnauthorized())).toContain('only with an access token limited to that sandbox')
  setLoginForTests(fake as never)
  expect(await asking({ authorization: 'Bearer x' }, async () => whyUnauthorized())).toBe('Unauthorized')
})

const withCookie = (session: string, headers: Record<string, string> = {}, path = '/sandboxes', method = 'GET') =>
  new Request(`http://p9m.lvh.me${path}`, { method, headers: { host: 'p9m.lvh.me', cookie: `p9m_session=${session}`, ...headers } })
const withToken = (token: string) => new Request('http://p9m.lvh.me/sandboxes', { headers: { host: 'p9m.lvh.me', authorization: `Bearer ${token}` } })
const incoming = (o: { method?: string; url?: string; headers?: Record<string, string> }) => ({ method: 'GET', url: '/', headers: {}, ...o }) as unknown as http.IncomingMessage
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))

describe('what stays open after its request', () => {
  const session: Principal = { sub: 'ann', role: 'user', via: 'session' }
  /** Opens one with these; what it was asked meanwhile, and how often it was told that it is over */
  async function open(asked: Parameters<typeof withLogin>[0], p: Principal, call: ReturnType<typeof vi.fn>) {
    setLoginForTests({ call } as never)
    const gone = vi.fn()
    const stop = await withLogin(asked, async () => whileAllowed(p, gone, 5))
    return { gone, stop }
  }

  it('a session: over once its certificate does not count, and only then', async () => {
    let owner: string | null = 'ann', required = false, down = false
    const call = vi.fn(async (op: string, _a: unknown) => {
      if (op === 'prove') return { signedIn: true, proof: 'x', principal: session, session: { exp: 2e9, idleLeft: null } }
      if (down) throw new Error('down')
      return { required, owner }
    })
    const { gone } = await open({ session: 's', renew: true, certificate: 'c' }, session, call)
    const looks = async (n = 3) => { const from = call.mock.calls.length; await vi.waitFor(() => expect(call.mock.calls.length).toBeGreaterThanOrEqual(from + n)) }
    owner = null; await looks()
    owner = 'ann'; await looks(); required = true; await looks()
    down = true; owner = null; await looks()
    expect(gone).not.toHaveBeenCalled()
    down = false
    await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(1))
    // Whether the session itself goes on is not asked, so that looking keeps none alive and ends none
    expect(call.mock.calls.filter(c => c[0] === 'prove')).toHaveLength(1)
    expect(call.mock.calls.at(-1)).toEqual(['certificates.check', { certificate: 'c' }])
    const asked = call.mock.calls.length
    await tick(30)
    expect([call.mock.calls.length, gone.mock.calls.length]).toEqual([asked, 1])
  })

  it('a token: over once it is revoked, or is asked for a certificate it does not come with', async () => {
    let signedIn = true
    const p = user('ann')
    const call = vi.fn(async () => (signedIn ? { signedIn, proof: 'x', principal: p } : { signedIn }))
    const { gone } = await open({ authorization: 'Bearer p9m_a', from: 'p9m-shop' }, p, call)
    await vi.waitFor(() => expect(call.mock.calls.length).toBeGreaterThan(3))
    expect(gone).not.toHaveBeenCalled()
    signedIn = false
    await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(1))
    expect(call).toHaveBeenLastCalledWith('prove', { authorization: 'Bearer p9m_a', from: 'p9m-shop' })
  })

  it('stopped, nobody is asked any more, and nothing is called', async () => {
    const call = vi.fn(async () => ({ signedIn: false }))
    call.mockResolvedValueOnce({ signedIn: true, proof: 'x', principal: user('ann') } as never)
    const { gone, stop } = await open({ authorization: 'Bearer p9m_a' }, user('ann'), call)
    stop()
    await tick(30)
    expect([call.mock.calls.length, gone.mock.calls.length]).toEqual([1, 0])
  })
})

describe('one question per request', () => {
  it('asks once however often the request asks who it is', async () => {
    const req = withCookie('s')
    await withLogin({ session: 's' }, async () => {
      expect(getPrincipal(req)).toEqual({ sub: 'admin', role: 'admin', via: 'session' })
      expect(pageSession(req)).toMatchObject({ sub: 'admin', role: 'admin', exp: expect.any(Number) })
      expect(getPrincipal(req)?.sub).toBe('admin')
      expect(await proofFor(getPrincipal(req)!)).toBe('proof-1')
    })
    expect(fake.asked).toHaveLength(1)
  })

  it('no credential: no call', async () => {
    const req = new Request('http://p9m.lvh.me/')
    await withLogin(askedOf(incoming({ headers: { cookie: 'theme=dark', authorization: 'Basic eDp5' } })), async () => {
      expect(getPrincipal(req)).toBeNull()
      expect(pageSession(req)).toBeNull()
    })
    expect(fake.asked).toEqual([])
  })

  it('a credential the service cannot take (too long) is not signed in, no error', async () => {
    fake.fail = new CallRefused('session: too long')
    await withLogin({ session: 's' }, async () => {
      expect(getPrincipal(withCookie('s'))).toBeNull()
      expect(await proveAlso({ authorization: 'Bearer long' })).toBeNull()
    })
  })

  it('the login service failed otherwise: whoever asks who it is gets that error, a page that does not goes on', async () => {
    fake.fail = new Error('p9m-login: prove failed (500)')
    expect(await withLogin({ session: 's' }, async () => 'answered')).toBe('answered')
    await expect(withLogin({ session: 's' }, async () => getPrincipal(withCookie('s')))).rejects.toThrow('prove failed (500)')
  })

  it('a wrong token with a good cookie: the token counts, and the cookie is not even sent', async () => {
    const both = incoming({ headers: { authorization: 'Bearer p9m_wrong', cookie: 'p9m_session=s' } })
    await withLogin(askedOf(both), async () => {
      const req = withCookie('s', { authorization: 'Bearer p9m_wrong' })
      expect(getPrincipal(req)).toBeNull()
      expect(pageSession(req)).toBeNull()
    })
    expect(fake.asked).toEqual([{ authorization: 'Bearer p9m_wrong' }])
  })

  it('the body limit of a Files upload asks nothing more', async () => {
    const h = new Headers({ authorization: 'Bearer p9m_a' })
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      expect(bodyLimit('PUT', '/sandboxes/p9m-mine/files/content', h)).toBeGreaterThan(DEFAULT_BODY_MAX)
    })
    expect(fake.asked).toHaveLength(1)
  })

  it('outside a context, without the tests\' prover: throws', () => {
    expect(() => getPrincipal(withCookie('s'))).toThrow('outside a request')
    expect(() => pageSession(new Request('http://p9m.lvh.me/'))).toThrow('outside a request')
    expect(() => keepProof('x', user('x'))).toThrow('outside a request')
    return expect(proofFor(user('alice@example.com'))).rejects.toThrow('outside a request')
  })
})

describe('requests apart', () => {
  it('two requests at once do not see each other', async () => {
    const one = (token: string, sub: string, wait: number) => withLogin({ authorization: `Bearer ${token}` }, async () => {
      const seen = []
      for (let i = 0; i < 3; i++) { await tick(wait); seen.push(getPrincipal(withToken(token))?.sub) }
      expect(seen).toEqual([sub, sub, sub])
      return proofFor(user(sub))
    })
    const [a, b] = await Promise.all([one('p9m_a', 'alice@example.com', 4), one('p9m_b', 'bob@example.com', 3)])
    expect(a).not.toBe(b)
  })

  it('another\'s credential, and another\'s principal, get nothing from this context', async () => {
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      expect(getPrincipal(withToken('p9m_b'))).toBeNull()
      expect(provedOf(withCookie('s'))).toBeNull()
      for (const p of [user('bob@example.com'), user('alice@example.com', { tokenId: 'another' }), user('alice@example.com', { via: 'session' })]) {
        await expect(proofFor(p)).rejects.toMatchObject({ name: 'ExecutorError', status: 401 })
      }
    })
  })

  it('a promise one request started and another awaits: each goes on as itself', async () => {
    let shared: Promise<string> | undefined
    const list = () => shared ??= (async () => { await tick(10); return proofFor(user('alice@example.com')) })()
    const a = withLogin({ authorization: 'Bearer p9m_a' }, async () => { await list(); return proofFor(user('alice@example.com')) })
    const b = withLogin({ authorization: 'Bearer p9m_b' }, async () => {
      await list()
      expect(getPrincipal(withToken('p9m_b'))?.sub).toBe('bob@example.com')
      await expect(proofFor(user('alice@example.com'))).rejects.toMatchObject({ status: 401 })
      return proofFor(user('bob@example.com'))
    })
    expect(await a).toBe(await shared)
    expect(await b).not.toBe(await shared)
  })

  it('work that goes on after the answer keeps its credential', async () => {
    let later!: Promise<string>
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => { later = (async () => { await tick(10); return proofFor(user('alice@example.com')) })() })
    expect(await later).toBe('proof-1')
  })

  it('an MCP tool\'s inner request gets the outer answer; one with another token gets null', async () => {
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      expect(mcpCaller(withToken('p9m_a'))).toMatchObject({ sub: 'alice@example.com' })
      expect(getPrincipal(new Request('http://localhost/me', { headers: { authorization: 'Bearer p9m_a' } }))?.sub).toBe('alice@example.com')
      expect(getPrincipal(new Request('http://localhost/me', { headers: { authorization: 'Bearer p9m_b' } }))).toBeNull()
    })
    expect(fake.asked).toHaveLength(1)
  })
})

describe('proofs', () => {
  const alice = user('alice@example.com')
  const start = () => vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
  const after = (s: number) => vi.setSystemTime(Date.now() + s * 1000)

  it('older than 45 s: a new proof with the same credential', async () => {
    start()
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      after(45)
      expect(await proofFor(alice)).toBe('proof-1')
      after(1)
      // Two at once share the question
      expect(await Promise.all([proofFor(alice), proofFor(alice)])).toEqual(['proof-2', 'proof-2'])
      expect(await proofFor(alice)).toBe('proof-2')
    })
    expect(fake.asked).toEqual([{ authorization: 'Bearer p9m_a' }, { authorization: 'Bearer p9m_a' }])
  })

  it('a proof asked for again never renews the session', async () => {
    start()
    await withLogin({ session: 's', renew: true }, async () => {
      after(50)
      await proofFor({ sub: 'admin', role: 'admin', via: 'session' })
    })
    expect(fake.asked).toEqual([{ session: 's', renew: true }, { session: 's' }])
  })

  it('counts from the question, not from a late answer', async () => {
    start()
    let open!: () => void
    fake.gate = new Promise(r => { open = r })
    const done = withLogin({ authorization: 'Bearer p9m_a' }, async () => { after(20); return proofFor(alice) })
    after(30); open()
    expect(await done).toBe('proof-2')
  })

  it('one the executor did not take: asked for anew at once, however fresh; only that one', async () => {
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      expect(await proofFor(alice)).toBe('proof-1')
      // Two calls refused with the same one share the question
      expect(await Promise.all([proofFor(alice, 'proof-1'), proofFor(alice, 'proof-1')])).toEqual(['proof-2', 'proof-2'])
      // A third, refused with the old one too, but late: the new one was never refused
      expect(await proofFor(alice, 'proof-1')).toBe('proof-2')
      expect(fake.asked).toHaveLength(2)
      fake.who.delete('p9m_a')
      await expect(proofFor(alice, 'proof-2')).rejects.toMatchObject({ status: 401 })
    })
  })

  it('one the executor did not take, of a grant: there is no asking for another', async () => {
    await withLogin({}, async () => {
      keepProof('from-a-grant', alice)
      expect(await proofFor(alice)).toBe('from-a-grant')
      await expect(proofFor(alice, 'from-a-grant')).rejects.toMatchObject({ status: 401 })
    })
  })

  it('signed out meanwhile: proofFor fails with 401', async () => {
    start()
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      fake.who.delete('p9m_a')
      expect(await proofFor(alice)).toBe('proof-1')
      after(46)
      await expect(proofFor(alice)).rejects.toMatchObject({ name: 'ExecutorError', status: 401 })
    })
  })

  it('the login service down when a new one is due: LoginDownError, and the next call asks again', async () => {
    start()
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      after(46)
      fake.fail = new LoginDownError()
      // The two share the failure too, and it stays a 503, never a 401
      const two = await Promise.allSettled([proofFor(alice), proofFor(alice)])
      expect(two.map(r => r.status === 'rejected' && r.reason instanceof LoginDownError)).toEqual([true, true])
      expect(fake.asked).toHaveLength(2)
      fake.fail = null
      expect(await proofFor(alice)).toBe('proof-3')
    })
  })

  it('a page that narrows the role gets the caller\'s proof', async () => {
    await withLogin({ session: 's' }, async () => {
      expect(await proofFor({ sub: 'admin', role: 'user', via: 'session' })).toBe('proof-1')
    })
  })

  it('staleProofs: the next one is asked for again, also when one was on its way', async () => {
    start()
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      staleProofs()
      expect(await proofFor(alice)).toBe('proof-2')
      after(46)
      let open!: () => void
      fake.gate = new Promise(r => { open = r })
      const before = proofFor(alice)
      staleProofs()
      const next = proofFor(alice)
      open()
      // proof-3 was asked for before: whoever waited for it does not get it either
      expect(await Promise.all([before, next, proofFor(alice)])).toEqual(['proof-4', 'proof-4', 'proof-4'])
      expect(await proofFor(alice)).toBe('proof-4')
    })
    expect(fake.asked).toHaveLength(4)
  })

  it('staleProofs while another credential is asked for: that answer is asked for again too', async () => {
    await withLogin({}, async () => {
      const also = proveAlso({ authorization: 'Bearer p9m_a' })
      staleProofs()
      await also
      expect(await proofFor(alice)).toBe('proof-2')
    })
  })

  it('two requests with the same credential ask each for their own new proof', async () => {
    start()
    let open!: () => void
    const waiting = new Promise<void>(r => { open = r })
    const one = () => withLogin({ authorization: 'Bearer p9m_a' }, async () => { await waiting; return Promise.all([proofFor(alice), proofFor(alice)]) })
    const both = Promise.all([one(), one()])
    await tick()
    after(46); open()
    const [[a1, a2], [b1, b2]] = await both
    expect([a1 === a2, b1 === b2, a1 === b1]).toEqual([true, true, false])
    expect(fake.asked).toHaveLength(4)
  })

  it('a new proof after the HTTP answer was sent: asked for with the same credential, the session not renewed', async () => {
    let later!: Promise<string>
    let answered!: () => void
    const sent = new Promise<void>(r => { answered = r })
    const server = http.createServer((req, res) => void withLogin({ ...askedOf(req), renew: true }, async () => {
      later = (async () => { await sent; after(46); return proofFor({ sub: 'admin', role: 'admin', via: 'session' }) })()
      res.end('done')
    }))
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    try {
      const text = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { headers: { cookie: 'p9m_session=s', connection: 'close' } })).text()
      expect(text).toBe('done')
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
      answered()
      expect(await later).toBe('proof-2')
      expect(fake.asked).toEqual([{ session: 's', renew: true }, { session: 's' }])
    } finally { await new Promise(r => server.close(r)) }
  })

  it('a proof kept from a grant counts for its principal, as long as it lasts', async () => {
    start()
    const granted = user('carol@example.com', { sandbox: 'p9m-c' })
    await withLogin({}, async () => {
      keepProof('granted', granted)
      staleProofs()
      after(58)
      expect(await proofFor(granted)).toBe('granted')
      after(1)
      await expect(proofFor(granted)).rejects.toMatchObject({ status: 401 })
    })
    expect(fake.asked).toEqual([])
  })

  it('kept with the credential of its token: asked for anew with it after 45 s', async () => {
    start()
    await withLogin({}, async () => {
      keepProof('granted', alice, { authorization: 'Bearer p9m_a' })
      after(45)
      expect(await proofFor(alice)).toBe('granted')
      after(1)
      expect(await proofFor(alice)).toBe('proof-1')
    })
    expect(fake.asked).toEqual([{ authorization: 'Bearer p9m_a' }])
  })

  it("after its user signed out, or everyone was: a session's proof is asked for anew, once; a token's is not", async () => {
    start()
    const boss: Principal = { sub: 'admin', role: 'admin', via: 'session' }
    try {
      await withLogin({ session: 's' }, async () => {
        after(1)
        recordSignOut('someone@example.com')
        expect(await proofFor(boss)).toBe('proof-1')
        recordSignOut('admin')
        after(1)
        expect([await proofFor(boss), await proofFor(boss)]).toEqual(['proof-2', 'proof-2'])
        // A date ahead of the clock (it was set back): each call asks once, none for ever
        recordSignOutAll(Date.now() + 60_000)
        expect(await proofFor(boss)).toBe('proof-3')
        expect(await proofFor(boss)).toBe('proof-4')
      })
      await withLogin({ authorization: 'Bearer p9m_a' }, async () => { expect(await proofFor(alice)).toBe('proof-5') })
    } finally { fs.rmSync(process.env.APP_SIGNOUTS_FILE!, { force: true }); _resetSignOuts() }
  })

  it('another credential in the same request: its own proof, and the request stays who it is', async () => {
    await withLogin({ authorization: 'Bearer p9m_a' }, async () => {
      expect(await proveAlso({ authorization: 'Bearer p9m_b' })).toMatchObject({ principal: { sub: 'bob@example.com' } })
      expect(getPrincipal(withToken('p9m_a'))?.sub).toBe('alice@example.com')
      expect(getPrincipal(withToken('p9m_b'))).toBeNull()
      expect([await proofFor(alice), await proofFor(user('bob@example.com'))]).toEqual(['proof-1', 'proof-2'])
    })
  })
})

/** The caller asked for, and a route, /mcp or the Hub (hub.lvh.me) answered as server.ts does (webAnswer.ts) */
async function served(run: (get: (path: string, headers?: Record<string, string>, method?: string, body?: string) => Promise<Response>) => Promise<void>, hub: () => Promise<Response> = async () => new Response('hub'), about?: () => Promise<Response>) {
  const routes: Record<string, () => Promise<{ default: (r: Request) => Response | Promise<Response> }>> = {
    'GET /about': () => import('../../../routes/about/GET'), 'GET /sandboxes': () => import('../../../routes/sandboxes/GET'),
    'GET /wake': () => import('../../../routes/wake/GET'), 'GET /me/active': () => import('../../../routes/me/active/GET'),
    'POST /me/active': () => import('../../../routes/me/active/POST'),
  }
  const routeOf = (key: string) => { if (!Object.hasOwn(routes, key)) throw new Error('not one of the routes of this test'); return routes[key] }
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    void withLogin(askedFor(path, req), async () => {
      const webReq = new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers as Record<string, string> })
      if (req.headers.host === 'hub.lvh.me') return answerWith(req, res, { log: ['[hub]'], body: () => 'Internal Server Error' }, async () => ({ response: await hub() }))
      if (path === '/mcp') return answerWith(req, res, { log: ['[mcp]'], body: String }, async () => {
        await readBody(req, 10)
        const caller = mcpCaller(webReq)
        return { response: caller instanceof Response ? caller : Response.json({ sub: caller.sub }) }
      })
      return answerWith(req, res, { log: ['[%s]', path], body: String }, async () => ({ response: about && path === '/about' ? await about() : await (await routeOf(`${req.method} ${path}`)()).default(webReq), renewFor: webReq }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  // node:http: fetch sets sec-fetch-mode itself
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET', body = '') => new Promise<Response>((resolve, reject) => {
    http.request({ port, host: '127.0.0.1', path, method, headers: { host: 'p9m.lvh.me', ...headers } }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const h = new Headers()
        for (const [k, v] of Object.entries(res.headers)) for (const x of [v ?? []].flat()) h.append(k, x)
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: h }))
      })
    }).on('error', reject).end(body)
  })
  try { await run(get) } finally { await new Promise(r => server.close(r)) }
}
const cookie = { cookie: 'p9m_session=s' }

describe('an error nobody foresaw', () => {
  const raw = 'connect ENOENT /run/p9m-executor/executor.sock'
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('not signed in: a general text, and the whole error in the log', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    vi.mocked(wakeByHost).mockRejectedValueOnce(new Error(raw))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await served(async get => {
      // A session cookie does not count where nobody asks who it is
      const res = await get('/wake', { host: 'shop.lvh.me', ...cookie })
      expect([res.status, await res.text()]).toEqual([500, 'Internal Server Error'])
    })
    expect(log.mock.calls.flat().map(String).join(' ')).toContain(raw)
  })

  it('a token that is nobody\'s is not signed in', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await served(async get => {
      const res = await get('/about', { authorization: 'Bearer p9m_unknown' })
      expect([res.status, await res.text()]).toEqual([500, 'Internal Server Error'])
    }, undefined, async () => { throw new Error(raw) })
  })

  it('signed in: the error itself, as before', async () => {
    fake.who.set('p9m_a', user('alice@example.com'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await served(async get => {
      const res = await get('/about', { authorization: 'Bearer p9m_a' })
      expect([res.status, await res.text()]).toEqual([500, `Error: ${raw}`])
    }, undefined, async () => { throw new Error(raw) })
  })
})

describe('the login service down', () => {
  beforeEach(() => { fake.fail = new LoginDownError(); vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('login down: a public page answers, GET /sandboxes is a 503', async () => {
    await served(async get => {
      expect((await get('/about', cookie)).status).toBe(200)
      const api = await get('/sandboxes', cookie)
      expect([api.status, api.headers.get('content-type'), await api.json()]).toEqual([503, 'application/json', { error: 'Sign-in is not available just now. Try again in a moment.' }])
      const page = await get('/sandboxes', { ...cookie, 'sec-fetch-mode': 'navigate' })
      expect([page.status, page.headers.get('content-type'), page.headers.get('cache-control')]).toEqual([503, 'text/html; charset=utf-8', 'no-store'])
      expect(await page.text()).toContain('Sign-in is not available just now')
      // Nobody signed in: that needs no login service to say
      expect((await get('/sandboxes')).status).toBe(401)
    })
  })

  it('login down: /mcp and the Hub are a 503 too', async () => {
    await served(async get => {
      expect((await get('/mcp', { authorization: 'Bearer p9m_a' }, 'POST')).status).toBe(503)
      const page = await get('/', { host: 'hub.lvh.me', 'sec-fetch-mode': 'navigate' })
      expect([page.status, page.headers.get('content-type')]).toEqual([503, 'text/html; charset=utf-8'])
    }, async () => { throw new LoginDownError() })
  })

  it('login down: GET /wake with a session cookie still wakes', async () => {
    const { wakeByHost } = await import('../../../services/wake')
    await served(async get => {
      const res = await get('/wake', { host: 'shop.lvh.me', ...cookie, authorization: 'Bearer the-apps-own' })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('waking up')
    })
    expect(wakeByHost).toHaveBeenCalledOnce()
    // Not even asked: a service that hangs holds up no wake, and an app's own token stays out of it
    expect(fake.asked).toEqual([])
  })
})

describe('signed out while the request was at work', () => {
  it('the API: 401; a page opened: to the sign-in; never the reason, nor a 500', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    await served(async get => {
      const api = await get('/', { host: 'hub.lvh.me' })
      expect([api.status, await api.json()]).toEqual([401, { error: 'Unauthorized' }])
      const page = await get('/', { host: 'hub.lvh.me', 'sec-fetch-mode': 'navigate' })
      expect([page.status, page.headers.get('location'), await page.text()]).toEqual([303, '/login', ''])
    }, async () => { throw new ExecutorError(401, 'proof: not signed in any more') })
    expect(said).not.toHaveBeenCalled()
    said.mockRestore()
  })
})

describe('another error', () => {
  it('who asks is not known: a 500 without its text, which is in the log; a body over the limit is a 413', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.fail = new Error('p9m-login: prove failed (500)')
    try {
      await served(async get => {
        const route = await get('/sandboxes', cookie)
        expect([route.status, await route.text()]).toEqual([500, 'Internal Server Error'])
        const mcp = await get('/mcp', { authorization: 'Bearer p9m_a' }, 'POST')
        expect([mcp.status, await mcp.text()]).toEqual([500, 'Internal Server Error'])
        const hub = await get('/', { host: 'hub.lvh.me' })
        expect([hub.status, await hub.text()]).toEqual([500, 'Internal Server Error'])
        expect(said.mock.calls.map(c => c.slice(0, -1))).toEqual([['[%s]', '/sandboxes'], ['[mcp]'], ['[hub]']])
        expect(said.mock.calls.slice(0, 2).map(c => String(c.at(-1)))).toEqual(Array(2).fill('Error: p9m-login: prove failed (500)'))
        const big = await get('/mcp', {}, 'POST', 'x'.repeat(11))
        expect([big.status, await big.json()]).toEqual([413, { error: 'Request body too large' }])
      }, async () => { throw new Error('broken') })
    } finally { said.mockRestore() }
  })
})

describe('handlers the tests call without a request', () => {
  const bob = user('bob@example.com')
  const own = () => setLoginForTests({ ...fake, proveNow: () => ({ signedIn: true, proof: 'held', principal: bob }) } as never)
  it('a proof held in one test', async () => {
    own()
    getPrincipal(withToken('p9m_b'))
    expect(await proofFor(bob)).toBe('held')
    // As tests/setup.ts does before each test
    newTestRound()
    await expect(proofFor(bob)).rejects.toMatchObject({ status: 401 })
  })
  it('another login service: nothing held from the one before', async () => {
    own()
    getPrincipal(withToken('p9m_b'))
    own()
    await expect(proofFor(bob)).rejects.toMatchObject({ status: 401 })
  })
})

describe('who is not asked for', () => {
  it('static files, swagger, the waiting page, the registry\'s notifications and everything on the internal port', () => {
    const req = incoming({ headers: { cookie: 'p9m_session=s' } })
    for (const p of ['/assets/style.css', '/swagger', '/swagger.json', '/wake', '/wake/ready', '/registry/notify', '/metrics', '/auth/app', '/traefik/access']) expect(askedFor(p, req), p).toEqual({})
    for (const p of ['/', '/mcp', '/sandboxes', '/auth/app/start', '/wakeful', '/assets', '/metrics/x', '/login']) expect(askedFor(p, req), p).toEqual({ session: 's' })
  })
})

describe('the session\'s idle time', () => {
  it('asks for a renewal only for a page opened and for POST /me/active', () => {
    const ask = (method: string, url: string, headers: Record<string, string> = {}) => askedOf(incoming({ method, url, headers: { ...cookie, ...headers } })).renew
    const nav = { 'sec-fetch-mode': 'navigate' }
    expect(ask('GET', '/', nav)).toBe(true)
    expect(ask('POST', '/me/active')).toBe(true)
    expect(ask('POST', '/me/active?x=1')).toBe(true)
    for (const [m, u, h] of [['GET', '/me/active'], ['GET', '/sandboxes', { 'sec-fetch-mode': 'cors' }], ['POST', '/backups', nav], ['POST', '/sandboxes']] as Array<[string, string, Record<string, string>?]>) expect(ask(m, u, h), `${m} ${u}`).toBeUndefined()
  })

  it('a background poll never renews; a navigation does, once', async () => {
    await served(async get => {
      const poll = await get('/me/active', cookie)
      expect([poll.status, poll.headers.getSetCookie()]).toEqual([200, []])
      expect(await poll.json()).toMatchObject({ idle_left: 600 })
      expect((await get('/about', cookie)).headers.getSetCookie()).toEqual([])
      const page = await get('/about', { ...cookie, 'sec-fetch-mode': 'navigate' })
      expect(page.headers.getSetCookie()).toEqual([expect.stringMatching(/^p9m_session=s-renewed; .*Max-Age=3(600|599)/)])
    })
  })

  it('POST /me/active renews once; one from another site gets no cookie', async () => {
    await served(async get => {
      const ok = await get('/me/active', { ...cookie, origin: 'http://p9m.lvh.me' }, 'POST')
      expect(ok.headers.getSetCookie()).toHaveLength(1)
      expect(await ok.json()).toMatchObject({ idle_left: 1800 })
      const refused = await get('/me/active', { ...cookie, origin: 'https://evil.example' }, 'POST')
      expect([refused.status, refused.headers.getSetCookie()]).toEqual([403, []])
    })
  })

  it('an answer that sets the session itself keeps its own; one with fixed headers is left as it is', async () => {
    const req = withCookie('s', { 'sec-fetch-mode': 'navigate' }, '/')
    await withLogin({ session: 's', renew: true }, async () => {
      const out = new Response(null, { headers: { 'set-cookie': 'p9m_session=; Max-Age=0' } })
      renewSession(req, out)
      expect(out.headers.getSetCookie()).toEqual(['p9m_session=; Max-Age=0'])
      expect(() => renewSession(req, Response.redirect('http://p9m.lvh.me/'))).not.toThrow()
      expect(renewedCookie(req)).toMatch(/^p9m_session=s-renewed;/)
      // Only for the request the session is of
      expect(renewedCookie(withCookie('other'))).toBeNull()
    })
  })
})

describe('GET /desktop/choose', () => {
  // The proof says admin whatever role the page names, so the executor's list has everyone's sandboxes
  it('an admin sees only their own sandboxes there', async () => {
    fake.who.set('root', { sub: 'root@example.com', role: 'admin', via: 'session' })
    const { default: choose } = await import('../../../routes/desktop/choose/GET')
    const text = await withLogin({ session: 'root' }, async () => (await choose(withCookie('root', {}, '/desktop/choose?id=d1'))).text())
    expect(text).toContain('p9m-mine')
    expect(text).not.toContain('p9m-other')
  })
})
