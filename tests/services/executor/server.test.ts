import { describe, it, expect, vi, afterEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { PassThrough, Duplex } from 'node:stream'
import { HeldError } from '../../../services/hold'
import type { Executor } from '../../../services/executor/ops'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, ShellHandle } from '../../../services/executor/types'
import { encodeCaller } from '../../../services/executor/wire'
import { testSocket } from '../../helpers/testSocket'

const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
const closers: Array<() => Promise<void>> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

function fakeExec(more: Partial<Executor> = {}): Executor {
  return {
    call: vi.fn(async (_c, op, args) => ({ op, args })) as never,
    shell: vi.fn(async () => { throw new Error('no shell') }),
    download: vi.fn(async () => { throw new Error('no download') }),
    upload: vi.fn(async () => undefined),
    ...more,
  }
}

async function serve(exec: Executor, o: { maxUpload?: number; onCall?: (e: CallRecord) => void } = {}) {
  const path = testSocket()
  const s = await startExecutorServer({ path, exec, maxUpload: o.maxUpload ?? 1024, onCall: o.onCall })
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
const asAnn = { 'x-p9m-principal': encodeCaller(ANN), 'content-type': 'application/json' }

describe('the executor server', () => {
  it('answers no Docker API and no path tricks: 404, empty', async () => {
    const path = await serve(fakeExec())
    for (const [m, p] of [['GET', '/containers/json'], ['POST', '/containers/create'], ['POST', '/v1.43/info'], ['POST', '/v1/../containers/create'], ['GET', '/v1/host.info'], ['POST', '/v1/no.such'], ['POST', '/v1/host.info/x']]) {
      const a = await request(path, m, p, { headers: asAnn })
      expect([m, p, a.status, a.body.length]).toEqual([m, p, 404, 0])
    }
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

  it('without a principal: 400, naming the rule; a bad request id too', async () => {
    const path = await serve(fakeExec())
    const a = await request(path, 'POST', '/v1/host.info', { headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(a.status).toBe(400)
    expect(JSON.parse(a.body.toString())).toMatchObject({ message: 'principal: missing', status: 400 })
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
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-principal: ${encodeCaller(ANN)}\r\nx-p9m-args: ${JSON.stringify({ name: 'p9m-a', cols: 80, rows: 24 })}\r\ncontent-length: 0\r\n\r\n`)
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
    // Someone else's id: not found
    const bob = await request(path, 'POST', '/v1/sandbox.shellResize', { headers: { ...asAnn, 'x-p9m-principal': encodeCaller({ sub: 'bob@x.test', role: 'user', via: 'session' }) }, body: JSON.stringify({ id, cols: 1, rows: 1 }) })
    expect(bob.status).toBe(404)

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
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-principal: ${encodeCaller(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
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

  it('a terminal refused: its status and error, no upgrade', async () => {
    const path = await serve(fakeExec({ shell: vi.fn(async () => { throw new Error('Sandbox not found: p9m-a') }) }))
    const sock = net.connect(path)
    await new Promise(r => sock.once('connect', r))
    sock.write(`POST /v1/sandbox.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-principal: ${encodeCaller(ANN)}\r\nx-p9m-args: {"name":"p9m-a","cols":80,"rows":24}\r\n\r\n`)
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
    const ok = await request(path, 'POST', '/v1/files.upload?name=p9m-a&path=%2Froot%2Fx', { headers: { 'x-p9m-principal': encodeCaller(ANN) }, body: Buffer.from('hello') })
    expect(ok.status).toBe(200)
    expect(exec.upload).toHaveBeenCalledWith(ANN, 'p9m-a', '/root/x', Buffer.from('hello'))
    const big = await request(path, 'POST', '/v1/files.upload?name=p9m-a&path=%2Froot%2Fy', { headers: { 'x-p9m-principal': encodeCaller(ANN) }, body: Buffer.alloc(5000) }).catch(() => ({ status: 413 }) as Answer)
    expect(big.status).toBe(413)
    expect(exec.upload).toHaveBeenCalledTimes(1)
    const bad = await request(path, 'POST', '/v1/files.upload?name=..&path=%2Froot%2Fy', { headers: { 'x-p9m-principal': encodeCaller(ANN) }, body: 'x' })
    expect(bad.status).toBe(400)
  })
})
