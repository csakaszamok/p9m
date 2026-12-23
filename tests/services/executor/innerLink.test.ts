import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { checked } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { systemCaller } from '../../../services/executor/index'
import { askInner, dropInner, wholeAnswer } from '../../../services/executor/innerLink'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { NO_INNER, refuseWithoutInner } from '../../../services/executor/select'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller } from '../../../services/executor/types'
import { END, type Question } from '../../../services/inner/wire'
import { NO_DOCKER } from '../../../services/noDocker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-link-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }, BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }
const { proofs, prove, proofFor } = testProofs()
const closers: Array<() => unknown> = []
const OK = '{"ok":true}\n', WHOLE = Buffer.of(END)

function sandbox(name: string, docker = true): string {
  const dir = path.join(root, 'ann@x.test', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const f of ['ca', 'cert', 'key']) fs.writeFileSync(path.join(dir, `certs/client/${f}.pem`), `its ${f}`)
  return dir
}
/** A reader of the test's: what it was asked, and what it says */
async function fakeReader(say: (s: net.Socket, q: Question) => void, at = testSocket()): Promise<{ asked: Question[]; at: string; close(): Promise<void> }> {
  const asked: Question[] = [], open = new Set<net.Socket>()
  const server = net.createServer(s => {
    open.add(s)
    s.on('error', () => {})
    s.once('data', c => { const q = JSON.parse(String(c)) as Question; asked.push(q); say(s, q) })
  })
  await new Promise<void>(r => server.listen(at, r))
  const close = () => { for (const s of open) s.destroy(); return new Promise<void>(r => { server.close(() => r()) }) }
  closers.push(close)
  vi.stubEnv('P9M_INNER_SOCKET', at)
  return { asked, at, close }
}
async function executor(exec = createInProcessExecutor()) {
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(exec), proofs, maxUpload: 1000, onCall: c => calls.push(c) })
  closers.push(() => server.close())
  /** As the bytes come, without a client that reads them */
  const post = (op: string, body: object, who = ANN) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ socketPath: socket, method: 'POST', path: `/v1/${op}`, agent: false, headers: { 'x-p9m-proof': prove(who) } }, res => {
      text(res).then(b => resolve({ status: res.statusCode!, body: b }), () => resolve({ status: res.statusCode!, body: 'broken off' }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  return { exec: createSocketExecutor({ path: socket, proofFor }), calls, post }
}
const why = (p: Promise<unknown>) => p.then(() => null, (e: { why?: string; message: string }) => e.why ?? e.message)

beforeAll(() => { fs.mkdirSync(root, { recursive: true }) })
beforeEach(() => { vi.stubEnv('SANDBOXES_DIR', root); sandbox('p9m-shop') })
afterEach(async () => {
  while (closers.length) await closers.pop()!()
  for (const n of ['p9m-shop', 'p9m-vm']) forgetSandboxDir(n)
  fs.rmSync(path.join(root, 'ann@x.test'), { recursive: true, force: true })
  vi.unstubAllEnvs(); vi.restoreAllMocks()
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe("the executor's way to the reader", { timeout: 20_000 }, () => {
  it('an answer reaches the web byte for byte, and the executor parses none of it', async () => {
    // Spaces nobody would write again, and what is no JSON at all
    let body = '[ {"Names" :[ "/é" ]} ,\n 1e0 ]'
    const { asked } = await fakeReader(s => { s.write(OK); s.write(body.slice(0, 7)); setTimeout(() => { s.write(body.slice(7)); s.end(WHOLE) }, 20) })
    const { post, calls } = await executor()
    expect(await post('inner.containers', { name: 'p9m-shop' })).toEqual({ status: 200, body })
    body = 'no JSON {{{'
    expect(await post('inner.containers', { name: 'p9m-shop' })).toEqual({ status: 200, body })
    expect(asked[0]).toEqual({ op: 'containers', name: 'p9m-shop', owner: 'ann@x.test', keys: { ca: 'its ca', cert: 'its cert', key: 'its key' }, args: {}, by: expect.any(String) as string })
    expect(calls.map(c => [c.op, c.status, c.target])).toEqual([['inner.containers', 200, 'p9m-shop'], ['inner.containers', 200, 'p9m-shop']])
  })

  it('a first line that is too long, no JSON, or names an unknown why is an error, never an exception', async () => {
    let line = ''
    await fakeReader(s => { s.end(line) })
    for (line of ['x'.repeat(100_000), `${JSON.stringify({ error: 'x'.repeat(20_000) })}\n`, 'nonsense\n', 'null\n', '{"why":"odd"}\n', '{"why":"constructor"}\n', '{}\n']) {
      expect([line.slice(0, 30), await why(askInner('apps', { name: 'p9m-shop' }))]).toEqual([line.slice(0, 30), 'the reader\'s answer about p9m-shop is not of its form'])
    }
    for (line of ['', '{"ok":true}', '{"why"']) expect(await why(askInner('apps', { name: 'p9m-shop' }))).toBe('no reader')
    line = '{"why":"timeout","cause":"x"}\n'
    expect(await why(askInner('apps', { name: 'p9m-shop' }))).toBe('timeout')
    line = '{"error":"too many","status":409}\n'
    await expect(askInner('logs', { name: 'p9m-shop' })).rejects.toMatchObject({ status: 409, message: 'too many' })
  })

  it('an answer that breaks off, or is longer than a list may be, is no whole one for the web', async () => {
    let end = Buffer.alloc(0), body = Buffer.from('[1]')
    await fakeReader(s => { s.write(OK); s.write(body); s.end(end) })
    const { post, exec } = await executor()
    expect(await post('inner.containers', { name: 'p9m-shop' })).toEqual({ status: 200, body: 'broken off' })
    await expect(exec.call(ANN, 'inner.containers', { name: 'p9m-shop' })).rejects.toThrow()
    end = WHOLE; body = Buffer.alloc(9 * 1024 * 1024, ' ')
    expect((await post('inner.containers', { name: 'p9m-shop' })).body).toBe('broken off')
    const many = wholeAnswer('p9m-shop', await askInner('containers', { name: 'p9m-shop' }), 100)
    await expect(text(many.body)).rejects.toMatchObject({ why: 'too long' })
  })

  it('logs with a line that never ends: the web gives up at 64 KiB of it, and the connection ends; the longest honest line comes through', async () => {
    const line = JSON.stringify({ container: 'c'.repeat(255), stream: 'out', line: '\u0000'.repeat(8192), t: '2026-10-02T09:00:01Z' })
    let sent = 0, cut = false
    await fakeReader(s => {
      s.write(OK); s.write(`${line}\n`)
      const more = () => { while (!s.destroyed && s.write(Buffer.alloc(64 * 1024, 'x'))) sent += 64 * 1024 }
      s.on('drain', more).on('close', () => { cut = true }); more()
    })
    const { exec } = await executor()
    const got: unknown[] = []
    await expect((async () => { for await (const e of await exec.logs(ANN, 'p9m-shop', { tail: 1, follow: true }, new AbortController().signal)) got.push(e) })()).rejects.toThrow('a line of the logs without an end')
    expect(got).toEqual([JSON.parse(line)])
    await vi.waitFor(() => expect(cut).toBe(true))
    expect(sent).toBeLessThan(4 * 1024 * 1024)
  })

  it.skipIf(process.platform === 'win32')('only a socket is dialled: no link, file or folder in its place', async () => {
    const { at, asked } = await fakeReader(s => { s.end(OK) }), other = `${at}-other`
    closers.push(() => { fs.rmSync(other, { recursive: true, force: true }) })
    vi.stubEnv('P9M_INNER_SOCKET', other)
    fs.symlinkSync(at, other)
    expect(await why(askInner('apps', { name: 'p9m-shop' }))).toBe('no reader')
    fs.rmSync(other); fs.writeFileSync(other, '')
    expect(await why(askInner('apps', { name: 'p9m-shop' }))).toBe('no reader')
    expect(asked).toEqual([])
  })

  it('no proof, another user\'s sandbox, no Docker in it: the reader is not asked', async () => {
    const { asked } = await fakeReader(s => { s.end(OK) })
    sandbox('p9m-vm', false)
    const { post } = await executor()
    expect((await post('inner.containers', { name: 'p9m-shop' }, BOB)).status).toBe(404)
    expect(await post('inner.containers', { name: 'p9m-vm' })).toMatchObject({ status: 409, body: expect.stringContaining(NO_DOCKER) as string })
    const none = new Promise<number>(r => { http.request({ socketPath: process.env.P9M_INNER_SOCKET, method: 'POST' }).on('error', () => r(0)).destroy() })
    await none
    expect(asked).toEqual([])
  })

  it('keys that are not there: refused, by the name of the error alone; said once an hour, for each sandbox', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { asked } = await fakeReader(s => { s.end(OK) })
    fs.rmSync(path.join(root, 'ann@x.test/p9m-shop/certs/client/key.pem'))
    await expect(askInner('apps', { name: 'p9m-shop' })).rejects.toMatchObject({ why: 'refused', cause: 'ENOENT' })
    await expect(askInner('containers', { name: 'p9m-shop' })).rejects.toMatchObject({ why: 'refused' })
    expect(asked).toEqual([])
    expect(log.mock.calls).toEqual([['[inner] p9m-shop: the executor cannot read the keys to its Docker (ENOENT)']])
    log.mockRestore()
  })

  it('the reader away: 503 at once; back: the next call works, with no restart of the others', async () => {
    const one = await fakeReader(() => { /* asked, and it ends before its first line */ })
    const { post } = await executor()
    const cut = post('inner.apps', { name: 'p9m-shop' })
    await vi.waitFor(() => expect(one.asked).toHaveLength(1))
    await one.close()
    const away = { status: 503, body: expect.stringContaining('Docker in p9m-shop cannot be reached just now: try again') as string }
    expect(await cut).toMatchObject(away)
    const from = performance.now()
    expect(await post('inner.apps', { name: 'p9m-shop' })).toMatchObject(away)
    expect(performance.now() - from).toBeLessThan(1000)
    await fakeReader(s => { s.write(OK); s.end(Buffer.concat([Buffer.from('[]'), WHOLE])) }, one.at)
    expect(await post('inner.apps', { name: 'p9m-shop' })).toEqual({ status: 200, body: '[]' })
  })

  it('the executor answers a wake within 100 ms while the reader stands still', async () => {
    const { asked } = await fakeReader(() => {})
    const real = createInProcessExecutor()
    const { exec } = await executor({ ...real, call: ((c: Caller, op: string, a: never) => op === 'sandbox.state' ? Promise.resolve({ running: true }) : real.call(c, op as never, a)) as never })
    const stuck = Array.from({ length: 30 }, () => exec.call(ANN, 'inner.apps', { name: 'p9m-shop' }).catch(() => {}))
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0))
    const took: number[] = []
    for (let i = 0; i < 5; i++) { const from = performance.now(); await exec.call(systemCaller('wake'), 'sandbox.state', { name: 'p9m-shop' }); took.push(performance.now() - from) }
    expect(Math.min(...took)).toBeLessThan(100)
    void stuck
  })

  it('who asked is gone: the reader is told by the end of the connection', async () => {
    let ended = 0
    const { asked } = await fakeReader(s => { s.write(OK); s.resume(); s.once('close', () => { ended++ }) })
    const early = new AbortController(), late = new AbortController()
    early.abort(new Error('gone'))
    await expect(askInner('logs', { name: 'p9m-shop' }, { signal: early.signal })).rejects.toThrow('gone')
    expect(asked).toEqual([])
    await askInner('logs', { name: 'p9m-shop' }, { signal: late.signal })
    late.abort()
    await vi.waitFor(() => expect(ended).toBe(1))
  })
})

describe('drop', { timeout: 20_000 }, () => {
  it('needs no keys, says whether the streams go too, and is waited for', async () => {
    const { asked } = await fakeReader(s => { s.end(OK) })
    await dropInner('p9m-gone')
    await dropInner('p9m-gone', { streams: true })
    expect(asked).toEqual([false, true].map(streams => ({ op: 'drop', name: 'p9m-gone', owner: '', keys: null, args: { streams }, by: expect.any(String) as string })))
  })
  it('never an error, and at most a second', async () => {
    vi.stubEnv('P9M_INNER_SOCKET', '')
    await dropInner('p9m-shop')
    vi.stubEnv('P9M_INNER_SOCKET', testSocket())
    await dropInner('p9m-shop')
    await fakeReader(() => {})
    const from = performance.now()
    await dropInner('p9m-shop')
    expect(performance.now() - from).toBeGreaterThan(900)
    expect(performance.now() - from).toBeLessThan(2000)
  })
})

it('a docker-compose.yml without p9m-inner: said in one line, with what to do, and the executor ends', () => {
  const did: unknown[] = [], deps = { log: (s: string) => did.push(s), hold: (ms: number) => did.push(ms), exit: (c: number) => did.push(c) }
  refuseWithoutInner('/run/x', 5, deps)
  expect(did).toEqual([])
  for (const none of [undefined, '']) refuseWithoutInner(none, 5, deps)
  expect(did).toEqual([`FATAL: ${NO_INNER}`, 5, 1, `FATAL: ${NO_INNER}`, 5, 1])
  expect(NO_INNER).not.toContain('\n')
  expect(fs.readFileSync(path.join(__dirname, '../../../services/executor/run.ts'), 'utf8').match(/^import .*$/gm)!.slice(0, 3).join('\n')).toMatch(/requiredExecutor.*\n.*requiredPrefix.*\n.*requiredInner/)
})
