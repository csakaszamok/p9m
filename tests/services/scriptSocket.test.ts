import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import http, { createServer } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoProof, scriptProof, web } from '../../scripts/web-call.mjs'
import { createSocketExecutor } from '../../services/executor/client'
import { executor, setExecutorForTests } from '../../services/executor/index'
import type { Executor } from '../../services/executor/ops'
import { startExecutorServer } from '../../services/executor/server'
import { answerWith } from '../../services/webAnswer'
import { askedFor, askedWith, proofFor, takeProof, withLogin } from '../../services/login/context'
import { login, proverForTests, setLoginForTests } from '../../services/login/index'
import { getPrincipal, requirePrincipal } from '../../services/principal'
import { scriptAllowed, startScriptSocket } from '../../services/scriptSocket'
import { attachTerminals } from '../../services/terminalServer'
import { ADMIN, scriptLogin } from '../helpers/fakeWeb'
import { importGraph, ROOT } from '../helpers/importGraph'
import { testProofs } from '../helpers/proofs'
import { testSocket } from '../helpers/testSocket'

const closers: Array<() => unknown> = []
let usual: Parameters<typeof setLoginForTests>[0]
const askedLogin = vi.fn(async () => ({ signedIn: false }))
beforeEach(() => {
  // The web's login service is asked nothing for a script
  usual = { ...login(), proveNow: proverForTests()! }
  askedLogin.mockClear()
  setLoginForTests({ call: askedLogin } as never)
})
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks()
  setLoginForTests(usual); setExecutorForTests(null)
  while (closers.length) await closers.pop()!()
})

/** The web's script socket with server.ts's handling of a request, p9m-login's for the scripts, and the executor behind a socket of its own */
async function stack(o: { proof?: () => string; call?: (op: string) => Promise<unknown>; route?: (req: Request) => Promise<Response> } = {}) {
  const l = testProofs()
  const ran: Array<[string, unknown]> = [], calls: Array<[number, string | undefined]> = [], heads: http.IncomingHttpHeaders[] = []
  const at = testSocket()
  const inner = { call: async (c: unknown, op: string) => { ran.push([op, c]); return o.call ? o.call(op) : null } } as unknown as Executor
  const ex = await startExecutorServer({ path: at, exec: inner, maxUpload: 1, onCall: e => calls.push([e.status, e.rule]), proofs: { ...l.proofs, check: t => { heads.push({ proof: t }); return l.proofs.check(t) } } })
  closers.push(() => ex.close())
  setExecutorForTests(createSocketExecutor({ path: at }))
  const route = o.route ?? (async (req: Request) => {
    const p = requirePrincipal(req)
    if (p instanceof Response) return p
    await executor().call(p, 'sandbox.stop', { name: 'p9m-a' })
    return Response.json({ sub: p.sub, via: p.via, headers: Object.fromEntries(req.headers) })
  })
  const socket = testSocket()
  const server = await startScriptSocket(async (req, res, _internal, script) => {
    takeProof(req)
    await withLogin(askedWith(req.url!, req, script), () =>
      answerWith(req, res, { log: ['[test]'], body: String }, async () => ({ response: await route(new Request(`http://localhost${req.url}`, { method: req.method, headers: req.headers as Record<string, string> })) })))
  }, { path: socket, log: () => {} })
  closers.push(() => new Promise(r => { server!.close(r); server!.closeAllConnections() }))
  const lg = await scriptLogin(o.proof ?? (() => l.prove(ADMIN)))
  closers.push(lg.close)
  vi.stubEnv('P9M_WEB_SOCKET', socket); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', lg.socket)
  return { l, ran, calls, heads, socket, lg }
}
/** As someone who writes their own request to the socket */
const raw = (socket: string, headers: http.OutgoingHttpHeaders | string[], url = '/sandboxes/p9m-a/stop', method = 'POST') => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.request({ socketPath: socket, method, path: url, headers: headers as http.OutgoingHttpHeaders, agent: false }, res => {
    let body = ''
    res.on('data', d => { body += d }); res.on('end', () => resolve({ status: res.statusCode!, body }))
  }).on('error', reject).end()
})

describe("the admin scripts' socket", () => {
  it('takes only the routes the scripts use', () => {
    for (const [m, u] of [['POST', '/sandboxes'], ['GET', '/sandboxes/p9m-a'], ['GET', '/sandboxes/p9m-a/ports'], ['GET', '/sandboxes/p9m-a/mounts'], ['PUT', '/sandboxes/p9m-a/ports'],
      ['POST', '/sandboxes/p9m-a/copy-claim'], ['POST', '/sandboxes/p9m-a/start'], ['POST', '/sandboxes/p9m-a/stop'], ['POST', '/sandboxes/p9m-a/keep-awake'],
      ['POST', '/audit/events'], ['GET', '/egress/settings'], ['GET', '/sandboxes'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/users/sign-out-all'], ['PUT', '/certificates/required'], ['GET', '/sandboxes/p9m-team_app'], ['GET', `/sandboxes/p9m-${'x'.repeat(63)}`],
      ['GET', `/sandboxes/myprefix-${'x'.repeat(63)}/ports`]]) expect(scriptAllowed(m, u), `${m} ${u}`).toBe(true)
    for (const [m, u] of [['DELETE', '/sandboxes/p9m-a'], ['PUT', '/egress/settings'], ['GET', '/admin'], ['POST', '/sandboxes/p9m-a/docker-keys'],
      ['GET', '/sandboxes/p9m-a/../admin'], ['GET', '/sandboxes/P9M-A'], ['GET', '/sandboxes/p9m.a'], ['GET', `/sandboxes/${'x'.repeat(129)}`], ['POST', '/tokens'], ['POST', '/certificates'], ['GET', '/certificates'], ['GET', '/me'], ['GET', '/pause'], ['GET', '/users'], ['DELETE', '/users/ann'], [undefined, '/sandboxes']]) expect(scriptAllowed(m, u), `${m} ${u}`).toBe(false)
  })

  it("a call with the admin's proof reaches the route as the admin, and the executor gets that proof", async () => {
    const s = await stack()
    if (process.platform !== 'win32') expect(fs.statSync(s.socket).mode & 0o777).toBe(0o600)
    const { status, json } = await web('POST', '/sandboxes/p9m-a/stop')
    expect([status, json.sub, json.via]).toEqual([200, 'admin', 'admin-token'])
    expect(s.ran).toEqual([['sandbox.stop', ADMIN]])
    expect(s.heads).toEqual([{ proof: s.lg.given[0] }])
    // No route sees it, and nobody was asked who it is
    expect(JSON.stringify(json)).not.toContain(s.lg.given[0].slice(-86))
    expect(askedLogin).not.toHaveBeenCalled()
    expect((await web('DELETE', '/sandboxes/p9m-a')).status).toBe(403)
    expect(s.ran).toHaveLength(1)
  })

  it('without one: 401, whatever else is sent', async () => {
    const s = await stack()
    const { l } = s
    const good = l.prove(ADMIN)
    for (const [what, h] of Object.entries<http.OutgoingHttpHeaders | string[]>({
      nothing: {}, empty: { 'x-p9m-proof': '' }, 'no proof': { 'x-p9m-proof': 'admin' },
      'a token': { authorization: 'Bearer the-admin-token' }, 'a session': { cookie: 'p9m_session=s' }, 'a principal': { 'x-p9m-principal': JSON.stringify(ADMIN) },
      "a user's": { 'x-p9m-proof': l.prove({ sub: 'ann@x.test', role: 'user', via: 'session' }) },
      "an admin's browser's": { 'x-p9m-proof': l.prove({ sub: 'admin', role: 'admin', via: 'session' }) },
      'a limited one': { 'x-p9m-proof': l.prove({ ...ADMIN, sandbox: 'p9m-a' }) },
      twice: ['host', 'p9m', 'x-p9m-proof', good, 'X-P9M-Proof', good],
    })) expect((await raw(s.socket, h)).status, what).toBe(401)
    expect(s.ran).toEqual([])
    expect(s.calls).toEqual([])
    expect(askedLogin).not.toHaveBeenCalled()
  })

  it('one that only says it is the admin (the web cannot tell): the executor does nothing for it', async () => {
    const s = await stack({ proof: () => testProofs().prove(ADMIN) })
    const { status, json } = await web('POST', '/sandboxes/p9m-a/stop')
    expect(status).toBe(401)
    expect(json.error).toMatch(/did not take this script's proof.*docker compose logs/)
    expect(s.calls).toEqual([[401, 'proof: signature']])
    expect(s.ran).toEqual([])
  })

  it("what a request asks after its proof's minute is refused: a script's cannot be renewed", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const later: unknown[] = []
    const s = await stack({
      call: async () => { vi.setSystemTime(Date.now() + 300_000); return null },
      route: async req => {
        const p = getPrincipal(req)!
        await executor().call(p, 'sandbox.stop', { name: 'p9m-a' })
        await executor().call(p, 'sandbox.state', { name: 'p9m-a' }).catch(err => later.push([err.status, err.rule]))
        later.push(getPrincipal(req)?.sub)
        return Response.json({})
      },
    })
    expect((await web('POST', '/sandboxes/p9m-a/stop')).status).toBe(200)
    expect(later).toEqual([[401, 'proof: expired'], 'admin'])
    expect(s.ran).toHaveLength(1)
  })

  it('an upgrade on it is a request like any other', async () => {
    const s = await stack()
    const h = { connection: 'Upgrade', upgrade: 'websocket', 'x-p9m-proof': s.l.prove(ADMIN) }
    expect((await raw(s.socket, h, '/sandboxes/p9m-a/terminal', 'GET')).status).toBe(403)
    expect(s.ran).toEqual([])
  })

  it('without its folder (an old docker-compose.yml) it says so and does not listen', async () => {
    const said: string[] = []
    expect(await startScriptSocket(async () => {}, { path: '/no/such/dir/web.sock', log: s => said.push(s) })).toBeNull()
    expect(said[0]).toMatch(/no socket for the admin scripts/)
  })
})

describe('x-p9m-proof on every other listener', () => {
  const PROOF = testProofs().prove(ADMIN)
  const SENT = [`x-p9m-proof: ${PROOF}`, `X-P9M-PROOF: ${PROOF}`, `x-p9m-proof: ${PROOF}\r\nX-P9m-Proof: ${PROOF}`]
  /** The bytes as they are, and what comes back */
  const send = (port: number, text: string) => new Promise<string>((resolve, reject) => {
    let got = ''
    const c = net.connect(port, '127.0.0.1', () => c.write(text))
    c.on('data', d => { got += d; if (got.includes('\r\n\r\n')) c.destroy() }).on('close', () => resolve(got)).on('error', reject)
  })

  it('x-p9m-proof on the public listener is ignored: nobody is signed in by it, and no code sees it', async () => {
    const seen: unknown[] = []
    const server = createServer((req, res) => {
      takeProof(req)
      void withLogin(askedFor('/sandboxes', req), async () => {
        const r = new Request('http://localhost/sandboxes', { headers: req.headers as Record<string, string> })
        seen.push([getPrincipal(r), 'x-p9m-proof' in req.headers, await proofFor(ADMIN).catch(e => e.status)])
        res.end('ok')
      })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    closers.push(() => server.close())
    for (const h of SENT) await send((server.address() as AddressInfo).port, `GET /sandboxes HTTP/1.1\r\nhost: a\r\n${h}\r\n\r\n`)
    expect(seen).toEqual(SENT.map(() => [null, false, 401]))
    expect(askedLogin).not.toHaveBeenCalled()
  })

  it('nor on an upgrade', async () => {
    const heads: Array<Record<string, unknown>> = []
    const server = createServer()
    attachTerminals(server, { check: async (_u: string, headers: Record<string, unknown>) => { heads.push(headers); return { ok: false, status: 401, reason: 'no' } }, run: vi.fn() } as never)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    closers.push(() => server.close())
    for (const h of SENT) expect(await send((server.address() as AddressInfo).port, `GET /sandboxes/p9m-a/terminal HTTP/1.1\r\nhost: a\r\nupgrade: websocket\r\nconnection: Upgrade\r\n${h}\r\n\r\n`)).toMatch(/^HTTP\/1.1 401 /)
    expect(heads.map(h => ['host' in h, 'x-p9m-proof' in h])).toEqual(SENT.map(() => [true, false]))
  })

  it('server.ts takes it off first of all, for each of its listeners; only the script socket hands one on', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8').replace(/\r/g, '')
    expect(src).toMatch(/async function handle\([^)]*\): Promise<void> \{\n(?: *\/\/.*\n)* *takeProof\(req\);/)
    expect([...src.matchAll(/createServer\((.*)/g)].map(m => m[1])).toEqual([
      expect.stringMatching(/^\(req, res\) => handle\(req, res, false\)\)/), expect.stringMatching(/^\(req, res\) => handle\(req, res, true\)\)/)])
    expect(src).toMatch(/startScriptSocket\(handle\)/)
    // Who is asking: as the stack above has it
    expect(src.match(/withLogin\(.*/g)).toEqual(['withLogin({ ...who, ...(certificate ? { certificate } : {}), ...(from ? { from } : {}) }, () => answer(req, res, path, inside));'])
    expect(src.match(/\bwho\s*=(?![=>]).*/g)).toEqual(['who = askedWith(path, req, scriptProof);'])
    // The header's name: nowhere else in the web
    const files = new Set(importGraph(['server.ts', 'routes/**'], { cut: ['services/executor/**'] }).flatMap(e => [e.from, e.to ?? '']).filter(f => f.endsWith('.ts')))
    expect([...files].filter(f => /x-p9m-proof/i.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))).sort()).toEqual(['services/login/context.ts'])
  }, 60_000)
})

describe('web-call.mjs', () => {
  it('web-call asks for a proof before each call', async () => {
    const s = await stack()
    for (let i = 0; i < 3; i++) await web('POST', '/sandboxes/p9m-a/stop')
    expect(s.lg.given).toHaveLength(3)
    expect(s.heads.map(h => h.proof)).toEqual(s.lg.given)
  })

  it('p9m-login not there: says which service, what to do and where to look, and the web is not asked', async () => {
    const s = await stack()
    vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', path.join(os.tmpdir(), 'none.sock'))
    const err = await web('POST', '/sandboxes/p9m-a/stop').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NoProof)
    expect(String(err)).toMatch(/p9m-login is not listening on .*none\.sock.*p9m-executor container.*docker compose logs p9m-login/)
    expect(s.ran).toEqual([])
  })
  it.skipIf(process.platform === 'win32')('a script says that in a line of its own, exit code 1, no stack', async () => {
    // clone-sandbox first asks Docker for its seccomp profile
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-bin-'))
    closers.push(() => fs.rmSync(bin, { recursive: true, force: true }))
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho '["name=seccomp,profile=builtin"]'\n`, { mode: 0o755 })
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, P9M_LOGIN_SCRIPTS_SOCKET: path.join(os.tmpdir(), 'none.sock') }
    for (const args of [['clone-sandbox.mjs', 'pack', 'p9m-a'], ['export-app.mjs', 'p9m-a', 'app'], ['pause.mjs', 'stop'], ['pause.mjs', 'count'], ['sign-out-all.mjs']]) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', args[0]), ...args.slice(1)], { env, encoding: 'utf8' })
      expect([r.status, r.stdout], args[0]).toEqual([1, ''])
      expect(r.stderr, args[0]).toMatch(new RegExp(`^${args[0].replace('.mjs', '')}: p9m-login is not listening on .*\\n$`))
    }
  }, 30_000)
  it('the web not there: says so', async () => {
    await stack()
    await expect(web('GET', '/sandboxes/p9m-a', undefined, { socket: path.join(os.tmpdir(), 'none.sock') })).rejects.toThrow(/web is not listening .*p9m-executor/)
  })
  it('p9m-login that does not answer, or gives something else: an end in time, and never what it gave', async () => {
    const answers: Array<[http.RequestListener, RegExp]> = [
      [() => {}, /p9m-login did not answer in 0\.05 s/],
      [(_q, r) => { r.writeHead(503).end() }, /p9m-login gave no proof \(503\)/],
      [(_q, r) => { r.end('s3cret') }, /p9m-login gave no proof \(200\)/],
      [(_q, r) => { r.end(JSON.stringify({ proof: 's3cret\r\nx: y' })) }, /p9m-login gave no proof \(200\)/],
      [(_q, r) => { r.end(JSON.stringify({ proof: ['s3cret'] })) }, /p9m-login gave no proof \(200\)/],
    ]
    for (const [listener, said] of answers) {
      const at = testSocket(), server = createServer(listener)
      await new Promise<void>(r => server.listen(at, r))
      closers.push(() => { server.closeAllConnections(); server.close() })
      const err = await scriptProof({ socket: at, timeoutMs: 50 }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(NoProof)
      expect(String(err)).toMatch(said)
      expect(String(err)).not.toContain('s3cret')
    }
  })
  it('the executor has no key yet: says what to wait for', async () => {
    const at = testSocket(), server = createServer((_q, r) => { r.writeHead(503).end(JSON.stringify({ error: 'Sign-in is not available just now. Try again in a moment.' })) })
    await stack()
    await new Promise<void>(r => server.listen(at, r))
    closers.push(() => server.close())
    const { status, json } = await web('GET', '/sandboxes/p9m-a', undefined, { socket: at })
    expect([status, json.error]).toEqual([503, expect.stringMatching(/^Sign-in is not available just now\. Try again in a moment\. .*docker compose logs p9m-login p9m-executor/)])
  })
  it('given up (Ctrl-C): at once, while it waits for the proof or for the web', async () => {
    await stack({ route: () => new Promise(() => {}) })
    const stop = new AbortController()
    const going = web('POST', '/sandboxes/p9m-a/stop', undefined, { signal: stop.signal })
    setTimeout(() => stop.abort(new Error('Stopped by the administrator')), 100)
    await expect(going).rejects.toThrow('Stopped by the administrator')
    await expect(web('POST', '/sandboxes/p9m-a/stop', undefined, { signal: stop.signal })).rejects.toThrow('Stopped by the administrator')
  })
})

describe('ADMIN_TOKEN', () => {
  it("no ADMIN_TOKEN in the web's environment, and no module of the web reads it", () => {
    const { services } = yaml.load(fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')) as { services: Record<string, unknown> }
    expect(Object.keys(services).filter(n => JSON.stringify(services[n]).includes('ADMIN_TOKEN'))).toEqual(['p9m-login'])
    const files = new Set(importGraph(['server.ts', 'routes/**']).flatMap(e => [e.from, e.to ?? '']).filter(f => /\.(ts|mjs|cjs)$/.test(f)))
    expect(files.size).toBeGreaterThan(200)
    // Several name it in a text; none reads it
    const reads = [...files].filter(f => /(?:env|environment)\??\s*(?:\.\s*ADMIN_TOKEN|\[\s*['"`]ADMIN_TOKEN)|\{[^}]*\bADMIN_TOKEN\b[^}]*\}\s*=/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    expect(reads).toEqual([])
  }, 60_000)
})
