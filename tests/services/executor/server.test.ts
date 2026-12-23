import { describe, it, expect, vi, afterEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { PassThrough, Duplex } from 'node:stream'
import { HeldError } from '../../../services/hold'
import type { Executor } from '../../../services/executor/ops'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, ShellHandle } from '../../../services/executor/types'
import { callerClass, STREAM_OPS } from '../../../services/executor/checks'
import { encodeCaller, OP_SCHEMAS } from '../../../services/executor/wire'
import { proofCheck } from '../../../services/executor/proof'
import { newKeyPair, signProof } from '../../../services/login/seal'
import type { Principal } from '../../../services/principal'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const { proofs, prove, keysOf } = testProofs()
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
const closers: Array<() => Promise<void>> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

function fakeExec(more: Partial<Executor> = {}): Executor {
  return {
    call: vi.fn(async (_c, op, args) => ({ op, args })) as never,
    shell: vi.fn(async () => { throw new Error('no shell') }),
    innerShell: vi.fn(async () => { throw new Error('no shell') }),
    download: vi.fn(async () => { throw new Error('no download') }),
    upload: vi.fn(async () => undefined),
    logs: vi.fn(async () => { throw new Error('no logs') }),
    ...more,
  }
}

async function serve(exec: Executor, o: { maxUpload?: number; onCall?: (e: CallRecord) => void; proofs?: typeof proofs } = {}) {
  const path = testSocket()
  const s = await startExecutorServer({ path, exec, proofs: o.proofs ?? proofs, maxUpload: o.maxUpload ?? 1024, onCall: o.onCall })
  closers.push(() => s.close())
  return path
}

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }
function request(socketPath: string, method: string, path: string, o: { headers?: Record<string, string>; body?: Buffer | string; slow?: boolean } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, headers: o.headers, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(o.body)
  })
}
const asAnn = { get 'x-p9m-proof'() { return prove(ANN) }, 'content-type': 'application/json' }
const WAKE = { 'x-p9m-principal': encodeCaller({ sub: 'system', role: 'system', via: 'system', task: 'wake' }) }
const said = (a: Answer) => [a.status, (JSON.parse(a.body.toString()) as { message: string }).message]

describe('the executor server', () => {
  it('answers no Docker API and no path tricks: 404, empty', async () => {
    const path = await serve(fakeExec())
    for (const [m, p] of [['GET', '/containers/json'], ['POST', '/containers/create'], ['POST', '/v1.43/info'], ['POST', '/v1/../containers/create'], ['GET', '/v1/host.info'], ['POST', '/v1/no.such'], ['POST', '/v1/host.info/x']]) {
      const a = await request(path, m, p, { headers: asAnn })
      expect([m, p, a.status, a.body.length]).toEqual([m, p, 404, 0])
    }
  })

  it('a target that is no address: 404, with and without an upgrade, and the executor goes on', async () => {
    const path = await serve(fakeExec())
    const raw = (target: string, more = '') => new Promise<string>((resolve, reject) => {
      const sock = net.connect(path)
      let got = ''
      sock.setTimeout(2000, () => { sock.destroy(); reject(new Error(`${target}: no answer`)) })
      sock.on('data', c => { got += c })
      sock.on('error', reject)
      sock.on('close', () => resolve(got.split('\r\n')[0]))
      sock.write(`POST ${target} HTTP/1.1\r\nhost: x\r\n${more || 'connection: close\r\n'}content-length: 0\r\n\r\n`)
    })
    for (const target of ['//', 'http://', '//x:99999/']) {
      expect([target, await raw(target)]).toEqual([target, 'HTTP/1.1 404 Not Found'])
      for (const to of ['p9m-shell', 'p9m-inner']) expect([target, to, await raw(target, `connection: Upgrade\r\nupgrade: ${to}\r\n`)]).toEqual([target, to, 'HTTP/1.1 404 Not Found'])
    }
    expect((await request(path, 'POST', '/v1/host.info', { headers: asAnn, body: '{}' })).status).toBe(200)
  })

  it('an operation: its answer as JSON, with the caller and request id passed on', async () => {
    const exec = fakeExec()
    const calls: CallRecord[] = []
    const path = await serve(exec, { onCall: e => calls.push(e) })
    const a = await request(path, 'POST', '/v1/sandbox.stop', { headers: { ...asAnn, 'x-p9m-request': 'req-1' }, body: JSON.stringify({ name: 'p9m-a' }) })
    expect(a.status).toBe(200)
    expect(JSON.parse(a.body.toString())).toEqual({ op: 'sandbox.stop', args: { name: 'p9m-a' } })
    expect(exec.call).toHaveBeenCalledWith(ANN, 'sandbox.stop', { name: 'p9m-a' }, { requestId: 'req-1' })
    expect(calls).toEqual([expect.objectContaining({ op: 'sandbox.stop', requestId: 'req-1', status: 200, target: 'p9m-a' })])
  })

  it('a bad request id: 400, naming the rule', async () => {
    const path = await serve(fakeExec())
    const b = await request(path, 'POST', '/v1/host.info', { headers: { ...asAnn, 'x-p9m-request': 'bad id!' }, body: '{}' })
    expect(JSON.parse(b.body.toString())).toMatchObject({ message: 'request: not of its form', status: 400 })
  })

  it('a body over 1 MiB: 413, not read whole', async () => {
    const exec = fakeExec()
    const path = await serve(exec)
    const a = await request(path, 'POST', '/v1/host.info', { headers: asAnn, body: JSON.stringify({ x: 'y'.repeat(2 * 1024 * 1024) }) }).catch(() => ({ status: 413 }) as Answer)
    expect(a.status).toBe(413)
    expect(exec.call).not.toHaveBeenCalled()
  })

  it("an error comes back with its class's name, status and fields", async () => {
    const exec = fakeExec({ call: vi.fn(async () => { throw new HeldError('p9m-a', { reason: 'backup', since: '' } as never) }) as never })
    const path = await serve(exec)
    const a = await request(path, 'POST', '/v1/sandbox.start', { headers: asAnn, body: JSON.stringify({ name: 'p9m-a' }) })
    expect(a.status).toBe(409)
    expect(JSON.parse(a.body.toString())).toMatchObject({ name: 'HeldError', code: 'HELD', message: 'p9m-a is being backed up: try again when that is done' })
  })

  it('a terminal: upgrade, both ways, resize, exit code, close kills it', async () => {
    const toShell = new PassThrough(), fromShell = new PassThrough()
    const stream = Duplex.from({ writable: toShell, readable: fromShell })
    const handle: ShellHandle = { stream, resize: vi.fn(async () => {}), exitCode: vi.fn(async () => 0), kill: vi.fn(async () => {}) }
    const exec = fakeExec({ shell: vi.fn(async () => handle) })
    const path = await serve(exec)

    const sock = net.connect(path)
    await new Promise(r => sock.once('connect', r))
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-proof: ${prove(ANN)}\r\nx-p9m-args: ${JSON.stringify({ name: 'p9m-a', cols: 80, rows: 24 })}\r\ncontent-length: 0\r\n\r\n`)
    const head = await new Promise<string>(r => { let buf = ''; const on = (c: Buffer) => { buf += c.toString(); if (buf.includes('\r\n\r\n')) { sock.off('data', on); r(buf) } }; sock.on('data', on) })
    expect(head).toMatch(/^HTTP\/1.1 101/)
    const id = /x-p9m-shell: ([0-9a-f-]+)/i.exec(head)![1]
    expect(exec.shell).toHaveBeenCalledWith(ANN, 'p9m-a', { cols: 80, rows: 24 })

    sock.write('echo hi\n')
    expect((await new Promise<Buffer>(r => toShell.once('data', r))).toString()).toBe('echo hi\n')
    fromShell.write('hi\n')
    expect((await new Promise<Buffer>(r => sock.once('data', r))).toString()).toBe('hi\n')

    const resize = await request(path, 'POST', '/v1/sandbox.shellResize', { headers: asAnn, body: JSON.stringify({ id, cols: 120, rows: 40 }) })
    expect(resize.status).toBe(200)
    expect(handle.resize).toHaveBeenCalledWith(120, 40)

    sock.destroy()
    await vi.waitFor(() => expect(handle.kill).toHaveBeenCalled())
  })

  it("a terminal that exits: its code is kept for the web to ask; it is not killed", async () => {
    const fromShell = new PassThrough()
    const stream = Duplex.from({ writable: new PassThrough(), readable: fromShell })
    const handle: ShellHandle = { stream, resize: vi.fn(async () => {}), exitCode: vi.fn(async () => 3), kill: vi.fn(async () => {}) }
    const path = await serve(fakeExec({ shell: vi.fn(async () => handle) }))
    const sock = net.connect(path)
    await new Promise(r => sock.once('connect', r))
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-proof: ${prove(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
    const head = await new Promise<string>(r => sock.once('data', (c: Buffer) => r(c.toString())))
    const id = /x-p9m-shell: ([0-9a-f-]+)/i.exec(head)![1]
    const closed = new Promise(r => sock.once('close', r))
    sock.resume()
    fromShell.end()
    await closed
    const exit = await request(path, 'POST', '/v1/sandbox.shellExit', { headers: asAnn, body: JSON.stringify({ id }) })
    expect(JSON.parse(exit.body.toString())).toEqual({ code: 3 })
    expect(handle.kill).not.toHaveBeenCalled()
  })

  it('a terminal whose connection is gone by the time its shell is there: the shell goes too', async () => {
    let ready!: (h: ShellHandle) => void
    const asked = vi.fn(() => new Promise<ShellHandle>(r => { ready = r }))
    const path = testSocket()
    const s = await startExecutorServer({ path, exec: fakeExec({ shell: asked }), proofs, maxUpload: 1 })
    const sock = net.connect(path)
    sock.on('error', () => {})
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-proof: ${prove(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
    await vi.waitFor(() => expect(asked).toHaveBeenCalled())
    await s.close()
    // Its own 'close' comes a moment after the server's
    await new Promise(r => setTimeout(r, 20))
    const handle: ShellHandle = { stream: new PassThrough(), resize: vi.fn(async () => {}), exitCode: vi.fn(async () => 0), kill: vi.fn(async () => {}) }
    ready(handle)
    await vi.waitFor(() => expect(handle.kill).toHaveBeenCalledTimes(1))
    expect(handle.stream.destroyed).toBe(true)
  })

  it('a terminal refused: its status and error, no upgrade', async () => {
    const path = await serve(fakeExec({ shell: vi.fn(async () => { throw new Error('Sandbox not found: p9m-a') }) }))
    const sock = net.connect(path)
    await new Promise(r => sock.once('connect', r))
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-proof: ${prove(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
    const text = await new Promise<string>(r => { let b = ''; sock.on('data', (c: Buffer) => { b += c }); sock.on('close', () => r(b)) })
    expect(text).toMatch(/^HTTP\/1.1 404/)
    expect(text).toContain('Sandbox not found: p9m-a')
  })

  it('a download is streamed: read slowly, the server holds under 1 MiB', async () => {
    const MiB = 1024 * 1024
    let made = 0
    async function* body() { for (let i = 0; i < 128; i++) { made += 64 * 1024; yield Buffer.alloc(64 * 1024, i) } }
    const path = await serve(fakeExec({ download: vi.fn(async () => ({ kind: 'file' as const, size: 8 * MiB, body: body() })) }))
    const got = await new Promise<{ headers: http.IncomingHttpHeaders; bytes: number; aheadMax: number }>((resolve, reject) => {
      const req = http.request({ socketPath: path, method: 'POST', path: '/v1/files.download', headers: asAnn, agent: false }, res => {
        let bytes = 0, aheadMax = 0
        res.on('data', (c: Buffer) => {
          bytes += c.length
          aheadMax = Math.max(aheadMax, made - bytes)
          res.pause(); setTimeout(() => res.resume(), 2)
        })
        res.on('end', () => resolve({ headers: res.headers, bytes, aheadMax }))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ name: 'p9m-a', path: '/root/big' }))
    })
    expect(got.headers['x-p9m-file-kind']).toBe('file')
    expect(got.headers['x-p9m-file-size']).toBe(String(8 * MiB))
    expect(got.bytes).toBe(8 * MiB)
    // What was made but not yet read: the socket's buffers both ways, never the whole file
    expect(got.aheadMax).toBeLessThan(2 * MiB)
  }, 30_000)

  it('an upload: its bytes passed on; past the limit 413 before it is read whole', async () => {
    const exec = fakeExec()
    const path = await serve(exec, { maxUpload: 1000 })
    const ok = await request(path, 'POST', '/v1/files.upload?name=p9m-a&path=%2Froot%2Fx', { headers: asAnn, body: Buffer.from('hello') })
    expect(ok.status).toBe(200)
    expect(exec.upload).toHaveBeenCalledWith(ANN, 'p9m-a', '/root/x', Buffer.from('hello'))
    const big = await request(path, 'POST', '/v1/files.upload?name=p9m-a&path=%2Froot%2Fy', { headers: asAnn, body: Buffer.alloc(5000) }).catch(() => ({ status: 413 }) as Answer)
    expect(big.status).toBe(413)
    expect(exec.upload).toHaveBeenCalledTimes(1)
    const bad = await request(path, 'POST', '/v1/files.upload?name=..&path=%2Froot%2Fy', { headers: asAnn, body: 'x' })
    expect(bad.status).toBe(400)
  })
})

describe('who a call is for', () => {
  const call = async (headers: Record<string, string | string[]>, o: { op?: string; body?: string; proofs?: typeof proofs } = {}) => {
    const exec = fakeExec(), calls: CallRecord[] = []
    const path = await serve(exec, { onCall: e => calls.push(e), proofs: o.proofs })
    const a = await request(path, 'POST', `/v1/${o.op ?? 'sandbox.stop'}`, { headers: { 'content-type': 'application/json', ...headers } as never, body: o.body ?? '{"name":"p9m-a"}' })
    return { a, exec, calls }
  }
  const root: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }

  it('a principal of role admin without a proof: 401, and the operation is not called', async () => {
    for (const c of [root, { ...root, role: 'user' }, { ...root, role: 'System' }, { ...root, role: 'SYSTEM' }, { ...root, role: ' system' }, { ...root, role: ['system'] }, {}, []]) {
      const { a, exec } = await call({ 'x-p9m-principal': JSON.stringify(c) })
      expect(said(a), JSON.stringify(c)).toEqual([401, 'proof: missing'])
      expect(exec.call).not.toHaveBeenCalled()
    }
    expect(said((await call({})).a)).toEqual([401, 'proof: missing'])
    expect(said((await call({ 'x-p9m-proof': '' })).a)).toEqual([401, 'proof: missing'])
  })
  it('a principal that only looks like a system task is refused', async () => {
    const wake = JSON.parse(WAKE['x-p9m-principal']) as object
    expect(said((await call({ 'x-p9m-principal': 'not json' })).a)).toEqual([400, 'principal: not JSON'])
    for (const more of [{ sub: 'admin' }, { task: 'root' }, { via: 'session' }, { creator: [] }]) {
      const { a, exec } = await call({ 'x-p9m-principal': JSON.stringify({ ...wake, ...more }) })
      expect([a.status, exec.call], JSON.stringify(more)).toEqual([400, expect.objectContaining({ mock: expect.objectContaining({ calls: [] }) })])
    }
  })
  it('a proof and a principal together: 400', async () => {
    for (const principal of [WAKE['x-p9m-principal'], encodeCaller(root), '']) for (const proof of [prove(ANN), '']) {
      const { a, exec } = await call({ 'x-p9m-proof': proof, 'x-p9m-principal': principal })
      expect(said(a)).toEqual([400, 'principal: with a proof'])
      expect(exec.call).not.toHaveBeenCalled()
    }
  })
  it('a header sent twice: 400, whatever its case', async () => {
    const exec = fakeExec()
    const path = await serve(exec)
    const send = (headers: string) => new Promise<string>((resolve, reject) => {
      const sock = net.connect(path, () => sock.write(`POST /v1/sandbox.stop HTTP/1.1\r\nhost: x\r\nconnection: close\r\n${headers}content-length: 16\r\n\r\n{"name":"p9m-a"}`))
      let text = ''
      sock.on('data', c => { text += c }); sock.on('close', () => resolve(text)); sock.on('error', reject)
    })
    const system = WAKE['x-p9m-principal'], admin = encodeCaller(root)
    for (const h of [`x-p9m-proof: ${prove(ANN)}\r\nX-P9M-Proof: ${prove(root)}\r\n`, `x-p9m-principal: ${system}\r\nX-P9m-Principal: ${admin}\r\n`, `x-p9m-principal: ${admin}\r\nx-p9m-principal: ${system}\r\n`]) {
      const text = await send(h)
      expect(text).toMatch(/^HTTP\/1.1 400/)
      expect(text).toContain('sent twice')
    }
    expect(exec.call).not.toHaveBeenCalled()
  })
  it("the caller is the proof's, with no iat, exp or for", async () => {
    const p: Principal = { sub: 'Kov\u00e1cs@x.test', role: 'user', via: 'token', tokenId: 't1', creator: ['p9m-a'] }
    const { a, exec } = await call({ 'x-p9m-proof': prove(p) })
    expect(a.status).toBe(200)
    expect(vi.mocked(exec.call).mock.calls[0][0]).toStrictEqual(p)
  })
  it('an old proof: 401 proof: expired; one of another key, or for something else, as well', async () => {
    expect(said((await call({ 'x-p9m-proof': prove(ANN, Date.now() - 61_000) })).a)).toEqual([401, 'proof: expired'])
    expect(said((await call({ 'x-p9m-proof': testProofs().prove(ANN) })).a)).toEqual([401, 'proof: signature'])
    expect(said((await call({ 'x-p9m-proof': keysOf(ANN.sub, []) })).a)).toEqual([401, 'proof: wrong use'])
  })
  it('no key file: a user gets 503, wake gets its answer', async () => {
    const none = proofCheck({ keyFile: '/none/public.pem' })
    expect(said((await call({ 'x-p9m-proof': prove(ANN) }, { proofs: none })).a)).toEqual([503, 'the login service has not started yet'])
    expect((await call(WAKE, { proofs: none })).a.status).toBe(200)
  })
  it('a new key after a restart of the login service: the first proof passes', async () => {
    let key = newKeyPair()
    const { exec, path } = await (async () => {
      const exec = fakeExec()
      return { exec, path: await serve(exec, { proofs: proofCheck({ keyFile: 'k', stat: () => key.publicPem, read: () => key.publicPem }) }) }
    })()
    const stop = () => request(path, 'POST', '/v1/sandbox.stop', { headers: { 'x-p9m-proof': signProof(ANN as Principal, key.privateKey) }, body: '{"name":"p9m-a"}' })
    expect((await stop()).status).toBe(200)
    key = newKeyPair()
    expect((await stop()).status).toBe(200)
    expect(exec.call).toHaveBeenCalledTimes(2)
  })
  it('the proof comes before the body: a refused one is answered while the body is still on its way', async () => {
    const exec = fakeExec()
    const path = await serve(exec)
    for (const op of ['sandbox.stop', 'files.upload?name=p9m-a&path=%2Froot%2Fx', 'files.download']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({ socketPath: path, method: 'POST', path: `/v1/${op}`, headers: { 'x-p9m-principal': encodeCaller(root), 'content-length': '1000' }, agent: false }, res => { resolve(res.statusCode!); req.destroy() })
        req.on('error', reject)
        req.write('{')
      })
      expect(status, op).toBe(401)
    }
    expect([exec.upload, exec.download, exec.call].map(f => vi.mocked(f as () => unknown).mock.calls.length)).toEqual([0, 0, 0])
  })
  it('a terminal without a proof is not opened', async () => {
    const exec = fakeExec()
    const path = await serve(exec)
    const sock = net.connect(path)
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-principal: ${encodeCaller(root)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
    const text = await new Promise<string>(r => { let b = ''; sock.on('data', c => { b += c }); sock.on('close', () => r(b)) })
    expect(text).toMatch(/^HTTP\/1.1 401/)
    expect(exec.shell).not.toHaveBeenCalled()
  })
  it('a refused proof is in the record, by its reason only', async () => {
    const bad = prove(ANN, Date.now() - 61_000)
    const { a, calls } = await call({ 'x-p9m-proof': bad, 'x-p9m-request': 'r-7' })
    expect(calls).toEqual([expect.objectContaining({ op: 'sandbox.stop', caller: null, requestId: 'r-7', status: 401, rule: 'proof: expired' })])
    for (const part of [bad, bad.slice(-86)]) expect(JSON.stringify(calls) + a.body.toString()).not.toContain(part)
  })
})

describe('every operation needs a known caller, or is known to need none', () => {
  const ops = [...Object.keys(OP_SCHEMAS), ...STREAM_OPS]
  it('each has its class: a new one without one fails here', () => {
    expect(ops.filter(op => !['user', 'system', 'none'].includes(callerClass(op) as string))).toEqual([])
    expect(ops.filter(op => callerClass(op) === 'none').sort()).toEqual(['sandbox.shellExit', 'sandbox.shellKill', 'sandbox.shellResize'])
    expect(callerClass('sandbox.new')).toBeUndefined()
    expect(callerClass('toString')).toBeUndefined()
  })
  it('without a caller each is a 401, but the three a shell\'s id is enough for', async () => {
    const exec = fakeExec()
    const path = await serve(exec)
    for (const op of ops.filter(op => op !== 'sandbox.shell' && op !== 'inner.shell')) {
      const a = await request(path, 'POST', `/v1/${op}`, { body: JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', cols: 80, rows: 24 }) })
      expect([op, a.status]).toEqual([op, callerClass(op) === 'none' ? op === 'sandbox.shellResize' ? 404 : 400 : 401])
    }
    expect(exec.call).not.toHaveBeenCalled()
  })
})

describe('a terminal goes on without its proof', () => {
  it('opened with a proof, it is resized and closed after 61 s, by its id alone; a wrong id is a 404', async () => {
    const handle: ShellHandle = { stream: Duplex.from({ writable: new PassThrough(), readable: new PassThrough() }), resize: vi.fn(async () => {}), exitCode: vi.fn(async () => 0), kill: vi.fn(async () => {}) }
    const calls: CallRecord[] = []
    const path = await serve(fakeExec({ shell: vi.fn(async () => handle) }), { onCall: e => calls.push(e) })
    const sock = net.connect(path)
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-proof: ${prove(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
    const head = await new Promise<string>(r => sock.once('data', c => r(c.toString())))
    const id = /x-p9m-shell: ([0-9a-f-]+)/i.exec(head)![1]
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 61_000)
      const by = (op: string, body: object) => request(path, 'POST', `/v1/sandbox.${op}`, { body: JSON.stringify(body) })
      expect((await by('shellResize', { id, cols: 120, rows: 40 })).status).toBe(200)
      expect(handle.resize).toHaveBeenCalledWith(120, 40)
      expect(JSON.parse((await by('shellExit', { id })).body.toString())).toEqual({ code: null })
      const wrong = '00000000-0000-4000-8000-000000000000'
      expect((await by('shellResize', { id: wrong, cols: 1, rows: 1 })).status).toBe(404)
      expect((await by('shellExit', { id: wrong })).status).toBe(404)
      expect((await by('shellKill', { id: wrong })).status).toBe(404)
      expect(handle.kill).not.toHaveBeenCalled()
      expect((await by('shellKill', { id })).status).toBe(200)
      expect(handle.kill).toHaveBeenCalled()
    } finally { vi.useRealTimers(); sock.destroy() }
    // Who opened it, though no call after that says so
    expect(calls.filter(c => c.status === 200).map(c => [c.op, c.caller])).toEqual([['sandbox.shellResize', ANN], ['sandbox.shellExit', ANN], ['sandbox.shellKill', ANN]])
  })
})
