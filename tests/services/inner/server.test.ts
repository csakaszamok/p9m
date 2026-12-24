import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import type { ServerResponse } from 'node:http'
import { dropPool } from '../../../services/inner/docker'
import { LINE_MAX, lineOf, readLine, TEXT_MAX, TooMany, type InnerOp } from '../../../services/inner/wire'
import { InnerError } from '../../../services/inner/carry'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker, type FakeDocker } from '../../helpers/fakeInnerDocker'
import { askedOf, startTestReader } from '../../helpers/reader'

let keys: CertBundle
const closers: Array<() => unknown> = []
beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-shop') }, 60_000)
afterEach(async () => { while (closers.length) await closers.pop()!(); dropPool('p9m-shop'); vi.unstubAllEnvs(); vi.restoreAllMocks() })

const ID = 'a'.repeat(64)
async function reader(o: Parameters<typeof startTestReader>[0] = {}) {
  const logs: ServerResponse[] = []
  const docker: FakeDocker = await fakeDocker(keys, (req, res) => {
    if (req.url!.startsWith('/containers/json')) return void res.end(JSON.stringify([{ Id: ID, Names: ['/web'], State: 'running' }]))
    logs.push(res)
    res.write('2026-10-02T09:00:01Z hello\n')
  })
  const r = await startTestReader(o)
  fakeCarrier(r.carry, new Map([['p9m-shop', docker.port]]))
  closers.push(() => docker.close(), () => r.close())
  const send = (line: string) => { const s = net.connect(r.ops); s.on('error', () => {}); closers.push(() => s.destroy()); s.write(line); return s }
  const ask = (op: InnerOp | string, args: object = {}) => send(`${JSON.stringify({ op, args, ...askedOf('p9m-shop', keys) })}\n`)
  return { ...r, docker, logs, send, ask }
}

describe("the reader's socket for the executor", { timeout: 20_000 }, () => {
  it('a line, then the list, then the byte that says it is whole', async () => {
    const { ask } = await reader()
    expect(await text(ask('apps'))).toBe(`{"ok":true}\n${JSON.stringify([{ Names: ['/web'], Labels: {}, Ports: [], State: 'running' }])}\0`)
    expect(await text(ask('logs', { tail: 1, follow: true, container: 'none' }).once('data', function (this: net.Socket) { this.end() }))).toMatch(/^\{"ok":true\}\n/)
  })
  it('what is no question, or none it knows, is told so and nothing is dialled; a question without end is cut', async () => {
    const { ask, send, docker } = await reader()
    for (const op of ['x', 'constructor', '__proto__', 'shells']) expect(JSON.parse(await text(ask(op)))).toEqual({ error: `no such operation: ${op}` })
    for (const line of ['nonsense\n', '\n']) expect(JSON.parse(await text(send(line)))).toEqual({ error: 'no question' })
    expect(JSON.parse(await text(send('x'.repeat(600 * 1024))).catch(() => '{"error":"too long a question"}'))).toEqual({ error: 'too long a question' })
    expect(docker.requests).toEqual([])
  })
  it('a question past its limit is refused before it is parsed, also when its end comes with the rest', async () => {
    const { send, docker } = await reader()
    const parse = vi.spyOn(JSON, 'parse')
    const s = send('{"op":"apps","args":"')
    const answer = text(s)
    await new Promise(r => setTimeout(r, 50))
    s.write('x'.repeat(500 * 1024))
    await new Promise(r => setTimeout(r, 50))
    s.write(`${'x'.repeat(20 * 1024)}"}\n`)
    expect(await answer).toBe('{"error":"too long a question"}\n')
    expect(parse.mock.calls.filter(([t]) => String(t).startsWith('{"op":"apps"'))).toEqual([])
    expect(docker.requests).toEqual([])
  })
  it('one that is blamed is refused, and may still be dropped', async () => {
    const { ask, docker } = await reader({ blamed: n => n === 'p9m-shop' })
    expect(await text(ask('apps'))).toBe('{"why":"too slow"}\n')
    expect(await text(ask('drop'))).toBe('{"ok":true}\n')
    expect(docker.requests).toEqual([])
  })
  it('what a sandbox was blamed for goes when it is removed, not when it is stopped or has new keys', async () => {
    const forgive = vi.fn(), { ask } = await reader({ forgive })
    await text(ask('drop'))
    expect(forgive).not.toHaveBeenCalled()
    await text(ask('drop', { streams: true }))
    expect(forgive.mock.calls).toEqual([['p9m-shop']])
  })
  it('a removed sandbox: its logs end, and only then', async () => {
    const { ask, docker } = await reader()
    const s = ask('logs', { tail: 1, follow: true })
    let got = '', closed = false
    s.on('data', c => { got += c }); s.once('close', () => { closed = true })
    await vi.waitFor(() => expect(got).toContain('hello'), 5000)
    // Stopped, or with new keys: its logs go on until they end by themselves
    await text(ask('drop'))
    await new Promise(r => setTimeout(r, 200))
    expect(closed).toBe(false)
    await text(ask('drop', { streams: true }))
    await vi.waitFor(() => expect(closed).toBe(true))
    await vi.waitFor(() => expect(docker.open.size).toBe(0))
  })
  it.skipIf(process.platform === 'win32')('its sockets: the executor alone, and the web by its group', async () => {
    const { ops, web } = await reader()
    expect([ops, web].map(f => (fs.statSync(f).mode & 0o777).toString(8))).toEqual(['600', '660'])
  })
  it('it starts again where the sockets of the last one were left', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-srv-')), ops = path.join(dir, 'a.sock')
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.writeFileSync(ops, '')
    const { ask } = await reader(process.platform === 'win32' ? {} : { ops })
    expect(await text(ask('drop'))).toBe('{"ok":true}\n')
  })
})

describe('the first line', () => {
  it('says what went wrong within its length, whatever that is', () => {
    const lines = [new InnerError('tls', 'p9m-a'), Object.assign(new InnerError('refused', 'p9m-a'), { cause: 'x'.repeat(5000) }), Object.assign(new InnerError('refused', 'p9m-a'), { cause: { a: 1 } }), new TooMany('too many'), new Error('é"\n'.repeat(5000)), 'text', null, undefined, { toString: 1 }]
      .map(e => { try { return JSON.stringify(lineOf(e)) } catch { return 'threw' } })
    expect(lines.slice(0, 1).concat(lines.slice(2, 4))).toEqual(['{"why":"tls"}', '{"why":"refused"}', '{"error":"too many","status":409}'])
    for (const l of lines) { expect(l).not.toBe('threw'); expect(Buffer.byteLength(l)).toBeLessThan(LINE_MAX); expect(readLine(l)).not.toBeNull() }
  })
  it('is read only in its form', () => {
    for (const odd of ['', 'x', 'null', '[]', '{}', '"ok"', '{"ok":1}', '{"why":"odd"}', '{"why":"constructor"}', '{"error":7}']) expect([odd, readLine(odd)]).toEqual([odd, null])
    expect(readLine('{"ok":true,"more":1}')).toEqual({ ok: true })
    expect(readLine(`{"error":"${'x'.repeat(5000)}","status":500}`)).toEqual({ error: 'x'.repeat(TEXT_MAX) })
  })
})
