import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import Dockerode from 'dockerode'
import { limitAnswers } from '../../services/innerDocker'
import { followLogs, innerLogSource, type LogEvent } from '../../services/sandboxLogs'
import { publicAppNames } from '../../services/appLinks'
import { tcpPortsOf, type InnerContainer } from '../../services/tcpNames'
import { hubAppsOf } from '../../services/hub/apps'
import { containerRows } from '../../services/sandboxContainers'
import { volumeRows } from '../../services/sandboxVolumes'
import { lineSplitter } from '../../services/logLines'

// A sandbox's Docker belongs to the sandbox: whatever it answers, the web service goes on. An error nobody catches ends
// the process: here such errors are collected instead, and there must be none.
const loose: unknown[] = []
const note = (e: unknown) => { loose.push(e) }
const KINDS = ['uncaughtException', 'unhandledRejection'] as const
const before = KINDS.map(k => process.listeners(k as 'uncaughtException'))
beforeAll(() => { for (const k of KINDS) { process.removeAllListeners(k); process.on(k, note) } })
afterAll(() => { KINDS.forEach((k, i) => { process.removeListener(k, note); for (const l of before[i]) process.on(k as 'uncaughtException', l) }) })

let server: http.Server, other: http.Server, reached = 0
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void
let upgraded: ((s: Duplex) => void) | null = null
const portOf = (s: net.Server) => (s.address() as AddressInfo).port
const listen = async (s: net.Server) => { await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); return portOf(s) }
const docker = () => limitAnswers(new Dockerode({ host: '127.0.0.1', port: portOf(server), protocol: 'http' }), { deadlineMs: 1000 })
const open = new Set<net.Socket>()
const drip = (s: net.Socket, what: string) => { const t = setInterval(() => s.write(what), 100); s.once('close', () => clearInterval(t)) }
const settle = () => new Promise(r => setTimeout(r, 100))

beforeAll(async () => {
  server = http.createServer((req, res) => answer(req, res))
  other = http.createServer((_req, res) => { reached++; res.end('[]') })
  await listen(server); await listen(other)
})
afterAll(() => { for (const s of [server, other]) { s.closeAllConnections(); s.close() } })
beforeEach(() => { loose.length = 0; reached = 0; upgraded = null; server.removeAllListeners('upgrade') })
afterEach(() => { expect(loose).toEqual([]) })

/** The same answer to a question, a followed log and a terminal: each is an error to who asked, and nothing else */
async function everyWay(): Promise<Array<Error & { statusCode?: number }>> {
  const c = docker().getContainer('x')
  const asks = [() => c.inspect(), () => c.logs({ follow: true, stdout: true }), () => docker().getExec('x').start({ hijack: true, stdin: true }), () => docker().listContainers()]
  const out = []
  // An answer that ends the process leaves the question open for good
  for (const ask of asks) out.push(await Promise.race([ask().then(() => new Error('answered'), (e: Error) => e), new Promise<Error>(r => setTimeout(r, 1500, new Error('no answer')))]))
  await settle()
  return out
}

describe("a sandbox's Docker that answers what Docker never does", { timeout: 20_000 }, () => {
  it.each([
    ['an address of another kind', () => 'nowhere:x'],
    ['an address without a host', () => 'http://'],
    ['a port there is not', () => 'http://127.0.0.1:99999/'],
    ['a port nobody listens on', () => 'http://127.0.0.1:1/'],
    ['another server', () => `http://127.0.0.1:${portOf(other)}/`],
  ])('a redirect is an error and is not followed: %s', async (_what, location) => {
    answer = (_req, res) => { res.writeHead(302, { location: location() }); res.end() }
    expect((await everyWay()).map(e => e.statusCode)).toEqual([302, 302, 302, 302])
    expect(reached).toBe(0)
  })

  it.each([
    ['a message that is no text', '{"message":{"toString":1}}'],
    ['an error that is no text', '{"error":{"toString":1,"valueOf":1}}'],
    ['a body that cannot be text', '{"toString":1,"valueOf":1}'],
    ['a message nested deep', `{"message":${'['.repeat(32_000)}${']'.repeat(32_000)}}`],
    ['a body nested deep', '['.repeat(32_000) + ']'.repeat(32_000)],
    ['null', 'null'],
  ])("an error's body: %s", async (_what, body) => {
    answer = (_req, res) => { res.statusCode = 500; res.end(body) }
    expect((await everyWay()).map(e => e.statusCode)).toEqual([500, 500, 500, 500])
  })

  it.each([['no body', ''], ['an empty message', '{"message":""}'], ['spaces', ' \n']])('an error without a text says so in plain words: %s', async (_what, body) => {
    answer = (_req, res) => { res.statusCode = 500; res.end(body) }
    for (const e of await everyWay()) {
      expect(e.message).toContain('it gave no reason')
      expect(e.message).not.toContain('[object')
    }
  })

  it('an ordinary error keeps its text', async () => {
    answer = (_req, res) => { res.statusCode = 409; res.end('{"message":"is not running"}') }
    expect((await everyWay())[2].message).toContain('is not running')
  })

  it('a terminal that is not opened, but answered: an error', async () => {
    answer = (_req, res) => { res.setHeader('content-length', 0); res.end() }
    const s = await docker().getExec('x').start({ hijack: true, stdin: true }).then(s => s as Duplex, (e: Error) => e)
    await settle()
    // As the terminal does when its tab goes
    if (!(s instanceof Error)) { try { s.destroy() } catch (e) { note(e) } }
    expect(s).toBeInstanceOf(Error)
  })

  it('a terminal cut off before anyone listens to it', async () => {
    server.on('upgrade', (_req, s: net.Socket) => {
      s.on('error', () => {})
      s.write('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n')
      setTimeout(() => s.resetAndDestroy(), 20)
    })
    const s = await docker().getExec('x').start({ hijack: true, stdin: true }) as unknown as Duplex
    await settle()
    expect(s.destroyed).toBe(true)
  })

  it.each([['an object', '{"a":1}'], ['a text', '"x"'], ['no JSON', 'x'], ['a number', '5']])('a list that is none (%s) is an error, also while its logs are followed', async (_what, body) => {
    let good = true
    answer = (req, res) => {
      if (req.url!.startsWith('/containers/json')) return void res.end(good ? '[]' : body)
      res.end(body)
    }
    const events: LogEvent[] = []
    const h = followLogs(innerLogSource('p9m-none', '/none', () => docker()), e => events.push(e), { relistMs: 20, settleMs: 0 })
    await h.ready
    good = false
    await Promise.race([h.done, settle()])
    await settle()
    expect(events.at(-1)).toMatchObject({ status: 'stopped' })
    h.stop()
    await expect(docker().listContainers()).rejects.toThrow('no list')
    await expect(docker().listVolumes()).rejects.toThrow('no list')
  })

  it('odd fields are left out, and every reader goes on', async () => {
    const odd = { toString: 1 }
    const good = { Id: 'b', Names: ['/web'], Image: 'nginx', State: 'running', Status: 'Up', Labels: { 'p9m.publish': 'true', 'p9m.access': 'public', 'p9m.title': 'Shop' },
      Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }], Mounts: [{ Type: 'volume', Name: 'data', Destination: '/d' }] }
    const list = [null, 5, 'x', [], {}, { Id: 'n', Names: null, Labels: null, Ports: null, Mounts: null },
      { Id: odd, Names: [odd], Labels: { 'p9m.publish': odd, 'p9m.title': 7, 'com.docker.compose.project': odd }, Ports: [null, { Type: 'tcp', PublicPort: odd, PrivatePort: odd }], Mounts: [null, odd] },
      { ...good, Id: 'c', Names: ['/bad'], Ports: [{ ...good.Ports[0], PublicPort: 99999 }, { ...good.Ports[0], PublicPort: 1.5 }, { ...good.Ports[0], PublicPort: -1 }] }, good]
    answer = (req, res) => { res.end(JSON.stringify(req.url!.startsWith('/volumes') ? { Volumes: [null, odd, { Name: odd, Driver: 'local' }, { Name: 'data', Driver: 'local', Labels: { x: odd } }] } : list)) }
    const got = await docker().listContainers() as unknown as InnerContainer[]
    expect(got.at(-1)).toEqual(good)
    expect([...publicAppNames('i', got).values()].map(a => a.port)).toEqual([8080])
    expect(tcpPortsOf('i', got, 'x.test').map(p => p.port)).toEqual([8080])
    expect(hubAppsOf('i', got, 'x.test', 'http').apps.map(a => a.title)).toEqual(['Shop'])
    expect(containerRows(got as never).find(r => r.name === 'web')).toMatchObject({ image: 'nginx', state: 'running' })
    const { Volumes } = await docker().listVolumes()
    expect(volumeRows(Volumes as never, got as never)).toMatchObject([{ name: 'data', containers: [{ name: 'bad' }, { name: 'web' }] }])
  })

  // deadlineMs is 1 s here: whatever comes meanwhile, a question ends by then, and a stream has begun
  const HEAD = 'HTTP/1.1 200 OK\r\n'
  it.each<[string, (s: net.Socket) => void]>([
    ['nothing', () => {}],
    ['an upgrade nobody asked for', s => { s.write('HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n') }],
    ['headers bit by bit', s => { s.write(`${HEAD}A: `); drip(s, 'a') }],
    ['one early answer after another', s => { drip(s, 'HTTP/1.1 103 Early Hints\r\n\r\n') }],
  ])('a question has an end, and a stream begins or has one: %s', async (what, say) => {
    const raw = net.createServer(s => { open.add(s); s.on('error', () => {}); s.once('close', () => open.delete(s)); s.once('data', () => say(s)) })
    await listen(raw)
    const c = limitAnswers(new Dockerode({ host: '127.0.0.1', port: portOf(raw), protocol: 'http' }), { deadlineMs: 1000 })
    const asks = [() => c.listContainers(), () => c.getContainer('x').logs({ follow: true, stdout: true }), ...(what.startsWith('an upgrade') ? [] : [() => c.getExec('x').start({ hijack: true, stdin: true })])]
    const ends = await Promise.all(asks.map(ask => Promise.race([ask().then(() => 'answered', (e: Error) => e.message), new Promise(r => setTimeout(r, 2500, 'still open'))])))
    expect(ends).toEqual(asks.map(() => expect.stringContaining('too long') as string))
    await expect.poll(() => open.size).toBe(0)
    raw.close()
  })

  it('a body bit by bit ends at the same time as its question; a stream that began goes on past it', async () => {
    answer = (req, res) => {
      if (req.url!.includes('/logs')) { res.write('a'); return void setTimeout(() => res.end('b'), 1500) }
      setTimeout(() => { res.write('['); drip(res.socket!, '1\r\n \r\n') }, 700)
    }
    const from = Date.now()
    await expect(docker().listContainers()).rejects.toThrow('too long')
    expect(Date.now() - from).toBeLessThan(1500)
    let text = ''
    for await (const c of await docker().getContainer('x').logs({ follow: true, stdout: true }) as unknown as AsyncIterable<Buffer>) text += c
    expect(text).toBe('ab')
  })

  it('a log frame larger than Docker makes is not kept in memory', () => {
    const lines: string[] = []
    const s = lineSplitter(false, (_o, l) => lines.push(l))
    const head = (n: number) => { const b = Buffer.alloc(8); b[0] = 1; b.writeUInt32BE(n, 4); return b }
    s.push(Buffer.concat([head(3), Buffer.from('ok\n'), head(0xffffffff)]))
    const chunk = Buffer.alloc(1024 * 1024, 'x')
    const from = process.memoryUsage().arrayBuffers
    for (let i = 0; i < 64; i++) s.push(chunk)
    s.end()
    expect(lines).toEqual(['ok'])
    expect(process.memoryUsage().arrayBuffers - from).toBeLessThan(16 * 1024 * 1024)
  })
})
