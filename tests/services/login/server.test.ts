import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPublicKey } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

vi.mock('openid-client', () => ({ discovery: vi.fn(async () => ({ issuer: 'mock' })), allowInsecureRequests: Symbol('insecure') }))

import { discovery } from 'openid-client'
import { principalCheck } from '../../../services/executor/wire'
import { createSocketForGateway, createSocketInvites, createSocketLogin, LoginDownError, timeoutOf } from '../../../services/login/client'
import { createLoginCore } from '../../../services/login/core'
import { login, proverForTests, setLoginForTests } from '../../../services/login/index'
import { startLogin } from '../../../services/login/main'
import { CallRefused, ProofRefused, type LoginApi, type LoginOps } from '../../../services/login/ops'
import { CREATOR_MAX, newKeyPair, signProof, verifyProof } from '../../../services/login/seal'
import { LIMITS, MAX_BODY, startForGatewayServer, startInvitesServer, startLoginServer, startScriptProofServer, type Limits } from '../../../services/login/server'
import { LOGIN_SCHEMAS } from '../../../services/login/wire'
import { testSocket } from '../../helpers/testSocket'

type Closing = { close(): Promise<void> }
let open: Closing[] = []
const kept = <T extends Closing>(c: T): T => { open.push(c); return c }
let logged: ReturnType<typeof vi.spyOn>
const log = () => logged.mock.calls.flat().join('\n')

beforeEach(() => { logged = vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(async () => { await Promise.all(open.map(c => c.close())); open = []; vi.restoreAllMocks(); vi.unstubAllEnvs() })

/** A core that answers what the test says, and keeps what it was asked */
const fake = (answer: (op: string, args: unknown) => unknown = () => null) => {
  const calls: Array<[string, unknown]> = []
  return { calls, call: (async (op: string, args: unknown) => { calls.push([op, args]); return answer(op, args) }) as LoginApi['call'] }
}
async function serve(core: LoginApi, limits?: Partial<Limits>) {
  const at = testSocket()
  const server = kept(await startLoginServer({ path: at, core, limits }))
  return { at, server }
}

interface Raw { status: number; body: string }
/** As sent: no client of ours in between, and a path goes as it is */
function send(at: string, method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: at, method, path: url, headers, agent: false }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', c => { text += c }).on('end', () => resolve({ status: res.statusCode!, body: text })).on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}
const post = (at: string, url: string, body: unknown) => send(at, 'POST', url, JSON.stringify(body))
const connect = (at: string) => new Promise<net.Socket>((resolve, reject) => {
  const s = net.connect(at, () => resolve(s))
  s.once('error', reject)
})
const closed = (s: net.Socket) => new Promise<void>(resolve => { s.on('error', () => {}); s.once('close', () => resolve()); s.resume() })
const signIn = { user: 'admin', password: 'hunter2', address: '1.2.3.4', site: 'admin' as const }

describe("the login service's server", () => {
  it("answers a call with the core's answer", async () => {
    const core = fake(() => ({ signedIn: false }))
    const { at } = await serve(core)
    expect(await post(at, '/v1/prove', { session: 'a.b', renew: true })).toEqual({ status: 200, body: '{"signedIn":false}' })
    expect(core.calls).toEqual([['prove', { session: 'a.b', renew: true }]])
    // No body: nothing given
    expect((await send(at, 'POST', '/v1/info')).status).toBe(200)
  })

  it.each([
    ['GET', '/v1/prove'], ['PUT', '/v1/prove'], ['POST', '/v1/nope'], ['POST', '/v1/../prove'], ['POST', '/v1/x/../prove'], ['POST', '/'],
    ['POST', '/v1/prove?x=1'], ['POST', '/v1/prove/'], ['POST', '/v1/toString'], ['POST', '/v1/__proto__'], ['POST', '/v1/scriptProof'], ['POST', 'http://x/v1/prove'],
  ])('%s %s is an empty 404', async (method, url) => {
    const core = fake()
    const { at } = await serve(core)
    expect(await send(at, method, url, '{}')).toEqual({ status: 404, body: '' })
    expect(core.calls).toEqual([])
  })

  it('a wrong shape is a 400 that does not repeat the password', async () => {
    const core = fake()
    const { at } = await serve(core)
    const r = await post(at, '/v1/adminSignIn', { ...signIn, password: { x: 'hunter2' } })
    expect(r.status).toBe(400)
    expect(r.body).toContain('password')
    expect(r.body).not.toContain('hunter2')
    expect(core.calls).toEqual([])
    expect(log()).toBe('')
  })

  it.each([
    ['an unknown key', 'prove', '{"session":"a","hunter2":1}'],
    ['__proto__', 'prove', '{"__proto__":{"session":"hunter2"}}'],
    ['a missing one', 'tokens.list', '{}'],
    ['a list', 'info', '["hunter2"]'],
    ['null', 'info', 'null'],
    ['not JSON', 'prove', '{"session":"hunter2'],
    ['a sandbox name that climbs', 'tokens.reach', '{"sandbox":"../hunter2"}'],
    ['a grant for something else', 'grant.make', '{"proof":"x","for":{"kind":"hunter2"}}'],
    ['a grant with more in it', 'grant.make', '{"proof":"x","for":{"kind":"creator","sandbox":null,"admin":true}}'],
    ['another site', 'oidc.begin', '{"site":"hunter2"}'],
    ['too long a text', 'hub.session', JSON.stringify({ cookie: 'hunter2'.repeat(5000) })],
  ])('%s is a 400 without what was sent', async (_n, op, body) => {
    const core = fake()
    const { at } = await serve(core)
    const r = await send(at, 'POST', `/v1/${op}`, body)
    expect(r.status).toBe(400)
    expect(JSON.parse(r.body)).toEqual({ rule: expect.any(String) })
    expect(r.body).not.toContain('hunter2')
    expect(core.calls).toEqual([])
  })

  it('too long a body is a 413, declared or not; the next call goes on', async () => {
    const core = fake()
    const { at } = await serve(core)
    const long = JSON.stringify({ session: 'x'.repeat(MAX_BODY) })
    expect(await send(at, 'POST', '/v1/prove', long)).toEqual({ status: 413, body: '' })
    expect(await send(at, 'POST', '/v1/prove', long, { 'transfer-encoding': 'chunked' })).toEqual({ status: 413, body: '' })
    expect(core.calls).toEqual([])
    expect((await post(at, '/v1/prove', {})).status).toBe(200)
  })

  it('a bad proof is a 401, a call that makes no sense a 400, what is broken a 500 without its text', async () => {
    const real = createLoginCore({ env: { LOGIN_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'login-wire-')), SESSION_SECRET: 's' } })
    const { at } = await serve(real)
    expect(await post(at, '/v1/tokens.list', { proof: 'made-up' })).toEqual({ status: 401, body: '{"why":"malformed"}' })
    const admin = real.scriptProof()
    expect(await post(at, '/v1/tokens.create', { proof: admin, name: 'x', expiresIn: '30d', sandbox: null, owner: 'ann@x.test' }))
      .toEqual({ status: 400, body: expect.stringContaining('owner') })

    const broken = await serve(fake(() => { throw Object.assign(new Error('/app/data/login/x cannot be read'), { code: 'EACCES' }) }))
    expect(await post(broken.at, '/v1/tokens.list', { proof: admin })).toEqual({ status: 500, body: '' })
    // Its log says what is wrong, never what was given
    expect(log()).toContain('tokens.list')
    expect(log()).toContain('/app/data/login/x cannot be read')
    expect(log()).not.toContain(admin)
  })

  it('the log leaves out an error that repeats what was given', async () => {
    const { at } = await serve(fake((_op, a) => { throw new TypeError(`bad: ${(a as { password: string }).password}`) }))
    expect(await post(at, '/v1/adminSignIn', signIn)).toEqual({ status: 500, body: '' })
    expect(log()).toContain('adminSignIn')
    expect(log()).toContain('TypeError')
    expect(log()).not.toContain('hunter2')
  })

  it.each([
    ['nothing', ''],
    ['half a header', 'POST /v1/prove HTTP/1.1\r\nhost: x\r\n'],
    ['half a body', 'POST /v1/prove HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{"sess'],
    ['a path that is not there, and half a body', 'POST /x HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{"sess'],
  ])('a connection that sends %s ends by itself', async (_n, text) => {
    const core = fake()
    const { at } = await serve(core, { headersMs: 100, requestMs: 200 })
    const s = await connect(at)
    const end = closed(s)
    s.write(text)
    await end
    expect(core.calls).toEqual([])
    expect(log()).toBe('')
  })

  it('more connections than it takes: the ones over are closed, and there is room again when the silent ones ended', async () => {
    const { at } = await serve(fake(() => ({ signedIn: false })), { connections: 5, headersMs: 400, requestMs: 400 })
    const silent = await Promise.all(Array.from({ length: 5 }, () => connect(at)))
    const ends = silent.map(closed)
    const l = createSocketLogin({ path: at })
    await expect(l.call('prove', {})).rejects.toBeInstanceOf(LoginDownError)
    await Promise.all(ends)
    expect(await l.call('prove', {})).toEqual({ signedIn: false })
  })

  /** Many requests in one go on one connection, without waiting for an answer */
  const pipelined = async (at: string, op: string, n: number, args: unknown = {}) => {
    const s = await connect(at), body = JSON.stringify(args)
    let text = ''
    s.on('error', () => {}).on('data', d => { text += d })
    s.write(`POST /v1/${op} HTTP/1.1\r\nhost: x\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`.repeat(n))
    return { s, statuses: () => [...text.matchAll(/HTTP\/1\.1 (\d+)/g)].map(m => Number(m[1])), text: () => text }
  }
  /** Calls stay under way until end() */
  const held = () => {
    let ends: Array<() => void> = []
    const core = fake(() => new Promise(r => { ends.push(() => r(null)) }))
    return { core, end: () => { const now = ends; ends = []; for (const e of now) e() } }
  }

  it.each([['prove', {}, 6], ['oidc.begin', { site: 'user' }, 2]])('calls under way are counted: %s over its cap is a 503 that closes, and the places come back', async (op, args, cap) => {
    const { core, end } = held()
    const { at } = await serve(core, { calls: 6, oidcCalls: 2, stopMs: 50 })
    const p = await pipelined(at, op, cap + 3, args)
    const gone = closed(p.s)
    await vi.waitFor(() => expect(core.calls).toHaveLength(cap))
    const over = await send(at, 'POST', `/v1/${op}`, JSON.stringify(args))
    expect(over).toEqual({ status: 503, body: '' })
    await expect(createSocketLogin({ path: at }).call(op as 'info', args)).rejects.toBeInstanceOf(LoginDownError)
    expect(core.calls).toHaveLength(cap)
    end()
    await gone
    expect(p.statuses()).toEqual([...Array(cap).fill(200), 503])
    expect(p.text()).toMatch(/503[^]*connection: close/i)
    const again = send(at, 'POST', `/v1/${op}`, JSON.stringify(args))
    await vi.waitFor(() => expect(core.calls).toHaveLength(cap + 1))
    end()
    expect((await again).status).toBe(200)
  })

  it('with every oidc place taken, prove still answers', async () => {
    const { at } = await serve(fake(op => op === 'prove' ? { signedIn: false } : new Promise(() => {})), { stopMs: 50 })
    const p = await pipelined(at, 'oidc.begin', LIMITS.oidcCalls + 5, { site: 'user' })
    await vi.waitFor(async () => expect((await post(at, '/v1/oidc.begin', { site: 'user' })).status).toBe(503))
    expect((await post(at, '/v1/prove', {})).status).toBe(200)
    p.s.destroy()
  })

  it('a call keeps its place when whoever asked has gone; one that fails gives it back', async () => {
    const { core, end } = held()
    const { at } = await serve(core, { calls: 1, stopMs: 50 })
    const p = await pipelined(at, 'prove', 1)
    await vi.waitFor(() => expect(core.calls).toHaveLength(1))
    const gone = closed(p.s)
    p.s.destroy()
    await gone
    expect((await post(at, '/v1/prove', {})).status).toBe(503)
    end()
    const next = post(at, '/v1/prove', {})
    await vi.waitFor(() => expect(core.calls).toHaveLength(2))
    end()
    expect((await next).status).toBe(200)
    const failing = await serve(fake(() => { throw new Error('x') }), { calls: 1 })
    for (let i = 0; i < 3; i++) expect((await post(failing.at, '/v1/prove', {})).status).toBe(500)
  })

  it('the caps as they are: 256 calls over several connections, 32 of oidc', async () => {
    expect(LIMITS).toMatchObject({ calls: 256, oidcCalls: 32 })
    const { core, end } = held()
    const { at } = await serve(core, { stopMs: 50 })
    const all = await Promise.all(Array.from({ length: 6 }, () => pipelined(at, 'prove', 50)))
    await vi.waitFor(() => expect(core.calls).toHaveLength(256))
    expect((await post(at, '/v1/prove', {})).status).toBe(503)
    expect(core.calls).toHaveLength(256)
    end()
    for (const p of all) p.s.destroy()
  })

  it.each(['prove', 'nope'])('answers nobody takes do not pile up: a connection with too many %s waiting is closed', async op => {
    const { core } = held()
    const { at } = await serve(core, { stopMs: 50 })
    const first = await pipelined(at, 'prove', 1)
    const gone = closed(first.s)
    await vi.waitFor(() => expect(core.calls).toHaveLength(1))
    first.s.write(`POST /v1/${op} HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}`.repeat(5000))
    await gone
    expect(core.calls.length).toBeLessThanOrEqual(LIMITS.waiting)
  })

  it('the limits are of an order that fits: ours answer in time, and stop before Docker kills', () => {
    expect(LIMITS.headersMs).toBeLessThanOrEqual(LIMITS.requestMs)
    expect(LIMITS.requestMs).toBeLessThanOrEqual(30_000)
    expect(LIMITS.idleMs).toBeGreaterThan(30_000) // an answer that waits for the provider
    expect(LIMITS.stopMs).toBeLessThan(10_000)
  })

  it.skipIf(process.platform === 'win32')('its socket: open to whoever mounts it, an old one is replaced, any other file is not', async () => {
    const at = testSocket()
    // What a killed process leaves: a socket file that nobody listens on
    const other = `${at}.old`
    const old = net.createServer()
    await new Promise<void>(r => old.listen(other, r))
    fs.renameSync(other, at)
    await new Promise(r => old.close(r))
    expect(fs.lstatSync(at).isSocket()).toBe(true)
    const server = await startLoginServer({ path: at, core: fake() })
    expect(fs.statSync(at).mode & 0o777).toBe(0o666)
    expect((await post(at, '/v1/info', {})).status).toBe(200)
    await server.close()
    expect(fs.existsSync(at)).toBe(false)

    fs.writeFileSync(at, 'mine')
    await expect(startLoginServer({ path: at, core: fake() })).rejects.toThrow(/not a socket/)
    expect(fs.readFileSync(at, 'utf8')).toBe('mine')
    fs.rmSync(at)
  })

  it('close: a call under way gets its answer, idle and half-sent connections do not hold it up', async () => {
    let answer!: (v: unknown) => void
    const core = fake(() => new Promise(r => { answer = r }))
    const { at, server } = await serve(core, { stopMs: 300 })
    const idle = await connect(at), half = await connect(at)
    const ends = [closed(idle), closed(half)]
    half.write('POST /v1/prove HTTP/1.1\r\nhost: x\r\n')
    const call = createSocketLogin({ path: at }).call('prove', {})
    await vi.waitFor(() => expect(core.calls).toHaveLength(1))
    const done = server.close()
    answer({ signedIn: false })
    expect(await call).toEqual({ signedIn: false })
    await done
    await Promise.all(ends)
    await expect(connect(at)).rejects.toThrow()
  })
})

describe('what each call takes', () => {
  const P = 'x.y'
  const FULL: { [K in keyof LoginOps]: LoginOps[K]['in'][] } = {
    info: [{}],
    prove: [{}, { authorization: 'Bearer é', session: 's', renew: false }, { authorization: 'Bearer x', certificate: 'MII', from: 'p9m-shop', bare: true }],
    'hub.session': [{ cookie: 'c' }],
    adminSignIn: [signIn, { ...signIn, user: '', password: 'tab\tünd\nline', site: 'hub' }],
    'oidc.begin': [{ site: 'admin' }, { site: 'user' }, { site: 'hub' }],
    'oidc.finish': [{ site: 'hub', query: '?code=a&state=b' }, { site: 'user', query: '', flow: 'f' }],
    signOut: [{}, { session: 's', hub: 'h' }],
    signOutAll: [{ proof: P }],
    'tokens.list': [{ proof: P }],
    'tokens.create': [{ proof: P, name: 'laptop', expiresIn: 'never', sandbox: null }, { proof: P, name: 'e', expiresIn: '30d', sandbox: 'p9m-a', owner: 'ann@x.test' }],
    'tokens.revoke': [{ proof: P, id: 'ab12' }],
    'tokens.reach': [{ sandbox: 'p9m-a' }],
    'tokens.forget': [{ sandbox: 'p9m-a' }],
    'tokens.addSandbox': [{ proof: P, tokenId: 'ab12', sandbox: 'p9m-a' }],
    'sshKeys.list': [{ proof: P }],
    'sshKeys.add': [{ proof: P, key: 'ssh-ed25519 A\nB' }, { proof: P, key: 'k', name: 'laptop' }],
    'sshKeys.remove': [{ proof: P, id: 'ab12' }],
    'sshKeys.signed': [{ owner: 'ann@x.test' }],
    'certificates.list': [{ proof: P }],
    'certificates.make': [{ proof: P, name: 'phone' }, { proof: P, name: 'Ann’s phone', owner: 'ann@x.test' }],
    'certificates.revoke': [{ proof: P, id: 'ab12' }],
    'invitations.make': [{ proof: P, name: 'phone' }, { proof: P, name: 'phone', owner: 'ann@x.test' }],
    'invitations.list': [{ proof: P }],
    'invitations.cancel': [{ proof: P, id: 'ab12' }],
    'projects.make': [{ proof: P, sandbox: 'p9m-a', docker: false }, { proof: P, sandbox: 'p9m-a', docker: true, owner: 'ann@x.test' }],
    'invitations.look': [{ code: 'c' }],
    'invitations.use': [{ code: 'c' }],
    'invitations.uses': [{}],
    'invitations.reported': [{ ids: [] }, { ids: ['4'.repeat(32)] }],
    'certificates.check': [{}, { certificate: 'MII' }],
    'certificates.require': [{ proof: P, on: true, certificate: 'MII' }, { proof: P, on: true, strict: true, certificate: 'MII' }, { proof: P, on: false }],
    'certificates.own': [{}],
    'certificates.wasStrict': [{}],
    'grant.make': [{ proof: P, for: { kind: 'sandbox', sandbox: 'p9m-a' } }, { proof: P, for: { kind: 'creator', sandbox: null }, owner: 'ann@x.test' }, { proof: P, for: { kind: 'keys', sandbox: 'p9m-a' } }],
    'grant.keys': [{ code: 'c' }],
    'grant.use': [{ code: 'c' }, { code: 'c', replaces: 'p9m_x', tokenName: 'n' }],
  }
  it('every call of LoginOps, and nothing beside its keys', () => {
    expect(Object.keys(LOGIN_SCHEMAS).sort()).toEqual(Object.keys(FULL).sort())
    for (const [op, all] of Object.entries(FULL)) for (const args of all) {
      const check = LOGIN_SCHEMAS[op as keyof LoginOps]
      expect(check(args, 'args'), op).toEqual({ ok: true, value: args })
      expect(check({ ...args, more: 1 }, 'args').ok, op).toBe(false)
      for (const key of Object.keys(args)) expect(check({ ...args, [key]: 7 }, 'args').ok, `${op}.${key}`).toBe(false)
    }
  })
})

describe("the web's client", () => {
  it('gives the refusals back as they were', async () => {
    const answers = [new ProofRefused('signed out'), new CallRefused('sandbox: not a sandbox name')]
    const { at } = await serve(fake(() => { throw answers.shift() }))
    const l = createSocketLogin({ path: at })
    const first = await l.call('tokens.list', { proof: 'x' }).catch(e => e)
    expect(first).toBeInstanceOf(ProofRefused)
    expect(first).toMatchObject({ status: 401, why: 'signed out', message: new ProofRefused('signed out').message })
    const second = await l.call('tokens.list', { proof: 'x' }).catch(e => e)
    expect(second).toBeInstanceOf(CallRefused)
    expect(second).toMatchObject({ status: 400, message: 'sandbox: not a sandbox name' })
  })

  it('a wrong shape and too long a call are CallRefused, without the value', async () => {
    const { at } = await serve(fake())
    const l = createSocketLogin({ path: at })
    for (const args of [{ cookie: 7 as unknown as string }, { cookie: 'hunter2'.repeat(MAX_BODY) }]) {
      const err = await l.call('hub.session', args).catch(e => e)
      expect(err).toBeInstanceOf(CallRefused)
      expect(err.message).not.toContain('hunter2')
    }
  })

  it.each([
    [200, ''], [200, 'p9m_hunter2'], [400, ''], [400, 'p9m_hunter2'], [400, '{}'], [400, 'null'], [400, '{"rule":7}'],
    [401, ''], [401, 'p9m_hunter2'], [401, '{}'], [401, 'null'], [401, '{"why":"p9m_hunter2"}'],
  ])('an answer not of its form (%i %s) is an error with a fixed text', async (status, body) => {
    const at = testSocket()
    const odd = http.createServer((req, res) => { req.resume(); res.writeHead(status, { connection: 'close' }).end(body) })
    await new Promise<void>(r => odd.listen(at, r))
    kept({ close: () => new Promise(r => odd.close(() => r())) })
    const err = await createSocketLogin({ path: at }).call('info', {}).catch(e => e)
    expect(err.constructor).toBe(Error)
    expect(err.message).toBe(`p9m-login: info: an answer not of its form (${status})`)
    expect(err.cause).toBeUndefined()
  })

  it('what is broken over there is an error of its own, not "down"', async () => {
    const { at } = await serve(fake(() => { throw new Error('x') }))
    const err = await createSocketLogin({ path: at }).call('info', {}).catch(e => e)
    expect(err).not.toBeInstanceOf(LoginDownError)
    expect(err.message).toBe('p9m-login: info failed (500)')
  })

  it('a call that makes keys is waited for longer: given up, its certificate would be lost', () => {
    for (const op of ['certificates.make', 'invitations.make', 'invitations.use', 'certificates.own', 'project', 'tokens.forget']) expect(timeoutOf(op), op).toBe(30_000)
    expect(timeoutOf('prove')).toBe(5_000)
  })

  it('a socket nobody answers on is LoginDownError, and so is one that says nothing for timeoutMs', async () => {
    const down = await createSocketLogin({ path: testSocket() }).call('info', {}).catch(e => e)
    expect(down).toBeInstanceOf(LoginDownError)
    expect(down).toMatchObject({ status: 503, message: 'Sign-in is not available just now. Try again in a moment.' })
    const { at } = await serve(fake(() => new Promise(() => {})), { stopMs: 50 })
    const l = createSocketLogin({ path: at, timeoutMs: 100 })
    await expect(l.call('info', {})).rejects.toBeInstanceOf(LoginDownError)
    await expect(l.call('oidc.begin', { site: 'hub' })).rejects.toBeInstanceOf(LoginDownError)
  })

  it('an answer cut short is LoginDownError', async () => {
    const at = testSocket()
    const half = http.createServer((_req, res) => { res.writeHead(200, { 'content-length': '100' }); res.write('{"oidc'); setTimeout(() => res.destroy(), 20) })
    await new Promise<void>(r => half.listen(at, r))
    kept({ close: () => new Promise(r => half.close(() => r())) })
    await expect(createSocketLogin({ path: at }).call('info', {})).rejects.toBeInstanceOf(LoginDownError)
  })

  it('many calls that wait for the provider do not hold up the others', async () => {
    const { at } = await serve(fake(op => op.startsWith('oidc.') ? new Promise(() => {}) : { signedIn: false }), { stopMs: 50 })
    const l = createSocketLogin({ path: at, timeoutMs: 1500 })
    const waiting = Array.from({ length: 100 }, () => l.call('oidc.begin', { site: 'user' }).catch(e => e))
    expect(await l.call('prove', {})).toEqual({ signedIn: false })
    for (const r of await Promise.all(waiting)) expect(r).toBeInstanceOf(LoginDownError)
  })

  it('goes on after the login service was started again', async () => {
    const { at, server } = await serve(fake(() => 1))
    const l = createSocketLogin({ path: at })
    expect(await l.call('info', {})).toBe(1)
    await server.close()
    await expect(l.call('info', {})).rejects.toBeInstanceOf(LoginDownError)
    kept(await startLoginServer({ path: at, core: fake(() => 2) }))
    expect(await l.call('info', {})).toBe(2)
  })

  it("a creator token's proof with as many sandboxes as there can be still gets through", async () => {
    const { privateKey } = newKeyPair()
    const creator = Array.from({ length: CREATOR_MAX }, (_, i) => `p9m-${String(i).padStart(4, '0')}${'a'.repeat(63)}`)
    const proof = signProof({ sub: 'é'.repeat(320), role: 'user', via: 'token', tokenId: 'a1', creator }, privateKey)
    const core = fake(() => [])
    const { at } = await serve(core)
    expect(await createSocketLogin({ path: at }).call('tokens.list', { proof })).toEqual([])
    expect(core.calls).toEqual([['tokens.list', { proof }]])
  })
})

describe("the scripts' socket", () => {
  it("gives the admin's proof and has no other call", async () => {
    const core = createLoginCore({ env: { LOGIN_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'login-scripts-')) } })
    const at = testSocket()
    kept(await startScriptProofServer({ path: at, proof: core.scriptProof }))
    if (process.platform !== 'win32') expect(fs.statSync(at).mode & 0o777).toBe(0o600)
    const r = await send(at, 'POST', '/v1/scriptProof')
    expect(r.status).toBe(200)
    expect(verifyProof(JSON.parse(r.body).proof, createPublicKey(core.publicPem), principalCheck))
      .toMatchObject({ principal: { sub: 'admin', role: 'admin', via: 'admin-token' } })
    for (const op of [...Object.keys(LOGIN_SCHEMAS), 'nope']) expect(await post(at, `/v1/${op}`, {}), op).toEqual({ status: 404, body: '' })
    expect(await send(at, 'GET', '/v1/scriptProof')).toEqual({ status: 404, body: '' })
    expect((await post(at, '/v1/scriptProof', { sub: 'ann' })).status).toBe(400)
  })
})

describe("p9m-invite's socket", () => {
  it('has its three calls, and not one of the web\'s', async () => {
    const calls: unknown[] = [], at = testSocket()
    kept(await startInvitesServer({ path: at, invites: { call: (async (op: string, args: unknown) => { calls.push([op, args]); return op === 'open' }) as never } }))
    const code = 'c'.repeat(43), invites = createSocketInvites({ path: at })
    expect([await invites.call('open', {}), await invites.call('look', { code }), await invites.call('use', { code, address: '2001:db8::7' })]).toEqual([true, false, false])
    expect(calls).toEqual([['open', {}], ['look', { code }], ['use', { code, address: '2001:db8::7' }]])
    for (const op of [...Object.keys(LOGIN_SCHEMAS), 'scriptProof', 'call', '__proto__', 'nope']) expect(await post(at, `/v1/${op}`, {}), op).toEqual({ status: 404, body: '' })
    for (const bad of [{}, { code: 'short', address: '1.1.1.1' }, { code }, { code, address: 'x' }, { code, address: '1.1.1.1', owner: 'ann@x.test' }]) expect((await post(at, '/v1/use', bad)).status, JSON.stringify(bad)).toBe(400)
    expect(calls).toHaveLength(3)
  })
})

describe("p9m-gateway's socket", () => {
  it('says whether a certificate counts, and nothing else', async () => {
    const calls: unknown[] = [], at = testSocket()
    kept(await startForGatewayServer({ path: at, api: { call: (async (op: string, args: unknown) => { calls.push([op, args]); return true }) as never } }))
    expect(await createSocketForGateway({ path: at }).call('counts', { certificate: 'TUlJ+/A=' })).toBe(true)
    expect(calls).toEqual([['counts', { certificate: 'TUlJ+/A=' }]])
    for (const op of [...Object.keys(LOGIN_SCHEMAS), 'open', 'look', 'use', 'project', 'scriptProof', 'call', '__proto__', 'nope']) expect(await post(at, `/v1/${op}`, { certificate: 'TUlJ' }), op).toEqual({ status: 404, body: '' })
    for (const bad of [{}, { certificate: '' }, { certificate: null }, { certificate: 'a,b' }, { certificate: 'a b' }, { certificate: 'TUlJ', owner: 'ann@x.test' }]) expect((await post(at, '/v1/counts', bad)).status, JSON.stringify(bad)).toBe(400)
    expect((await post(at, '/v1/counts', { certificate: 'a'.repeat(10_000) })).status).toBe(413)
    expect(calls).toHaveLength(1)
  })
})

describe("the login service's process", () => {
  const settings = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-main-'))
    return { LOGIN_DATA_DIR: path.join(dir, 'login'), P9M_LOGIN_KEY_OUT: path.join(dir, 'public.pem'), P9M_LOGIN_SOCKET: testSocket(), P9M_LOGIN_SCRIPTS_SOCKET: testSocket(), ADMIN_TOKEN: 'root-token' } as NodeJS.ProcessEnv
  }
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })

  it('the key file is there, 0444, before the socket answers', async () => {
    const env = settings(), key = env.P9M_LOGIN_KEY_OUT!
    // A web socket that cannot be made: the key was written before it was tried
    await expect(startLogin({ env: { ...env, P9M_LOGIN_SOCKET: path.join(path.dirname(key), 'not-there', 'login.sock') } })).rejects.toThrow()
    const first = fs.readFileSync(key, 'utf8')
    expect(first).toContain('PUBLIC KEY')
    kept(await startLogin({ env }))
    // A new start, a new key, in the place of the old file
    expect(fs.readFileSync(key, 'utf8')).not.toBe(first)
    if (process.platform !== 'win32') expect(fs.statSync(key).mode & 0o777).toBe(0o444)
    expect(fs.readdirSync(path.dirname(key)).filter(f => f.includes('.tmp'))).toEqual([])
    const r = await createSocketLogin({ path: env.P9M_LOGIN_SOCKET! }).call('prove', { authorization: 'Bearer root-token' })
    expect(r.signedIn && verifyProof(r.proof, createPublicKey(fs.readFileSync(key, 'utf8')), principalCheck)).toMatchObject({ principal: { sub: 'admin' } })
  })

  it('both sockets close; when the second cannot be made, the first does not stay', async () => {
    const env = settings()
    const running = await startLogin({ env })
    expect((await send(env.P9M_LOGIN_SCRIPTS_SOCKET!, 'POST', '/v1/scriptProof')).status).toBe(200)
    await running.close()
    for (const at of [env.P9M_LOGIN_SOCKET!, env.P9M_LOGIN_SCRIPTS_SOCKET!]) await expect(connect(at)).rejects.toThrow()
    await expect(startLogin({ env: { ...env, P9M_LOGIN_SCRIPTS_SOCKET: path.join(env.LOGIN_DATA_DIR!, 'not-there', 's.sock') } })).rejects.toThrow()
    await expect(connect(env.P9M_LOGIN_SOCKET!)).rejects.toThrow()
  })

  it("p9m-invite's and p9m-gateway's sockets only where docker-compose.yml has a volume for them", async () => {
    const at = testSocket(), gatewayAt = testSocket(), env: NodeJS.ProcessEnv = { ...settings(), P9M_LOGIN_INVITES_SOCKET: at, P9M_LOGIN_GATEWAY_SOCKET: gatewayAt }
    const running = await startLogin({ env })
    expect(await createSocketInvites({ path: at }).call('open', {})).toBe(false)
    expect(await createSocketForGateway({ path: gatewayAt }).call('counts', { certificate: 'TUlJ' })).toBe(false)
    await expect(startLogin({ env: { ...env, P9M_LOGIN_SOCKET: testSocket(), P9M_LOGIN_SCRIPTS_SOCKET: testSocket() } })).rejects.toThrow(/another p9m-login/)
    await running.close()
    for (const k of ['P9M_LOGIN_SOCKET', 'P9M_LOGIN_SCRIPTS_SOCKET', 'P9M_LOGIN_INVITES_SOCKET', 'P9M_LOGIN_GATEWAY_SOCKET'] as const) await expect(connect(env[k]!)).rejects.toThrow()
  })

  it('a second one on the same volumes does not start: the key and the sockets stay the first one\'s', async () => {
    const env = settings()
    kept(await startLogin({ env }))
    const key = fs.readFileSync(env.P9M_LOGIN_KEY_OUT!, 'utf8')
    await expect(startLogin({ env })).rejects.toThrow(`another p9m-login answers on ${env.P9M_LOGIN_SOCKET}`)
    // Also when only the scripts' socket is the same
    await expect(startLogin({ env: { ...env, P9M_LOGIN_SOCKET: testSocket() } })).rejects.toThrow(/another p9m-login/)
    expect(fs.readFileSync(env.P9M_LOGIN_KEY_OUT!, 'utf8')).toBe(key)
    expect((await post(env.P9M_LOGIN_SOCKET!, '/v1/info', {})).status).toBe(200)
    expect((await send(env.P9M_LOGIN_SCRIPTS_SOCKET!, 'POST', '/v1/scriptProof')).status).toBe(200)
  })

  it('asks the provider once at its start; one that cannot be reached is a warning, and it runs', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(discovery).mockClear()
    kept(await startLogin({ env: settings() }))
    expect(discovery).not.toHaveBeenCalled()
    const oidc = { OIDC_ISSUER: 'https://accounts.x.test', OIDC_CLIENT_ID: 'cid', OIDC_CLIENT_SECRET: 'csecret' }
    kept(await startLogin({ env: { ...settings(), ...oidc } }))
    await vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(1))
    expect(warned).not.toHaveBeenCalled()
    vi.mocked(discovery).mockRejectedValueOnce(new Error('fetch failed'))
    const env: NodeJS.ProcessEnv = { ...settings(), ...oidc, OIDC_CLIENT_ID: 'other' }
    kept(await startLogin({ env }))
    await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(1))
    expect(warned.mock.calls[0][0]).toMatch(/WARNING.*accounts\.x\.test.*fetch failed/)
    expect(warned.mock.calls[0][0]).not.toContain('csecret')
    expect(await createSocketLogin({ path: env.P9M_LOGIN_SOCKET! }).call('info', {})).toMatchObject({ oidc: true })
    // An address that is none is no reason to stop either
    kept(await startLogin({ env: { ...settings(), ...oidc, OIDC_ISSUER: 'not an address' } }))
    await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(2))
  })
})

describe('login()', () => {
  it("in the tests: a core of this process, with the environment as it is at each call, and its prover", async () => {
    vi.stubEnv('ADMIN_TOKEN', 'set-by-this-test')
    const a = { authorization: 'Bearer set-by-this-test' }
    expect(await login().call('prove', a)).toMatchObject({ signedIn: true, principal: { sub: 'admin' } })
    expect(proverForTests()!(a)).toMatchObject({ signedIn: true })
    vi.stubEnv('ADMIN_TOKEN', 'another')
    expect(await login().call('prove', a)).toEqual({ signedIn: false })
  })
  it("a test's own; null: the web's, over p9m-login's socket, without a prover", async () => {
    const before = login(), prover = proverForTests()!
    try {
      const mine = fake(() => 'mine')
      setLoginForTests(mine)
      expect(await login().call('info', {})).toBe('mine')
      expect(proverForTests()).toBeNull()
      setLoginForTests(null)
      const { at } = await serve(fake(() => 'over the socket'))
      vi.stubEnv('P9M_LOGIN_SOCKET', at)
      expect(await login().call('info', {})).toBe('over the socket')
      expect(proverForTests()).toBeNull()
    } finally { setLoginForTests({ call: before.call, proveNow: prover }) }
  })
})
