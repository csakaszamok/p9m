import { afterEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { createGatewayClient } from '../../../services/gateway/client'
import { runGateway } from '../../../services/gateway/main'
import { startGatewayServer } from '../../../services/gateway/server'
import type { GatewayApi, GatewayOps } from '../../../services/gateway/wire'
import { certPair } from '../../helpers/certPair'
import { testSocket } from '../../helpers/testSocket'

const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!(); vi.restoreAllMocks() })

const idOf = (p: { cert: string }) => crypto.createHash('sha256').update(p.cert).digest('hex')
type Web = { [K in keyof GatewayOps]: (args: GatewayOps[K]['in'], signal?: AbortSignal) => Promise<GatewayOps[K]['out']> }

/** A web that answers as told, on a real socket; what it was asked is in calls */
async function web(over: Partial<Web> = {}, path = testSocket()) {
  const calls: Array<[string, unknown]> = []
  const own = { ...certPair('*.x.test') }
  const is = { closed: false, ca: null as string | null, pair: { key: own.key, cert: own.cert } }
  const ops: Web = {
    resolve: async () => null, traffic: async () => null,
    state: async () => ({ closed: is.closed, ca: is.ca, pair: idOf(is.pair) }), pair: async () => is.pair, ...over,
  }
  const api: GatewayApi = { call: (op, args, signal) => { calls.push([op, args]); return ops[op](args as never, signal) as never } }
  const server = await startGatewayServer({ path, api })
  const stop = () => { server.closeAllConnections(); server.close() }
  closers.push(stop)
  return { path, calls, is, stop, asked: (op: string) => calls.filter(([o]) => o === op).map(([, a]) => a) }
}
async function gateway(path: string, counts: (certificate: string) => Promise<boolean> = async () => { throw new Error('nobody asks') }) {
  const said: string[] = []
  const g = runGateway({ web: createGatewayClient({ path }), login: { call: (_, { certificate }) => counts(certificate) }, host: async () => '127.0.0.1', port: 0, everyMs: 20, log: l => { said.push(l) } })
  closers.push(() => g.stop())
  const port = async () => { await vi.waitFor(() => expect(g.server()?.listening).toBe(true)); return (g.server()!.address() as net.AddressInfo).port }
  return { said, port, server: g.server }
}
async function echo() {
  const s = net.createServer(sock => { sock.on('error', () => {}); sock.pipe(sock) })
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
  return (s.address() as net.AddressInfo).port
}
async function connect(port: number, servername: string, own: { cert?: string; key?: string } = {}) {
  const s = tls.connect({ port, host: '127.0.0.1', servername, rejectUnauthorized: false, ...own })
  s.on('error', () => {})
  closers.push(() => s.destroy())
  await new Promise<void>((resolve, reject) => { s.once('secureConnect', resolve); s.once('close', () => reject(new Error('closed'))) })
  return s
}
const says = (s: tls.TLSSocket, text: string) => new Promise<string>((resolve, reject) => { s.once('data', d => resolve(d.toString())); s.once('close', () => reject(new Error('closed'))); s.write(text) })
const ends = (s: net.Socket) => new Promise<void>(r => { if (s.destroyed) r(); else s.once('close', () => r()) })

describe('p9m-gateway asks the web', () => {
  it('where a connection goes, and serves the certificate the web gives', async () => {
    const target = await echo()
    const w = await web({ resolve: async () => ({ host: '127.0.0.1', port: target }) })
    const g = await gateway(w.path)
    const s = await connect(await g.port(), 'a-db-tcp.x.test')
    expect(await says(s, 'hi')).toBe('hi')
    expect(s.getPeerCertificate().subject.CN).toBe('*.x.test')
    expect(w.asked('resolve')).toEqual([{ sni: 'a-db-tcp.x.test', ip: '127.0.0.1', through: false, certificate: null }])
    // At once: SSH may be about to lose its sandbox to sleep. Which names count is the web's to say
    expect(w.asked('traffic')).toEqual([{ sni: 'a-db-tcp.x.test', through: false }])
  })
  it("a sandbox's dockerd: the TLS goes through as it came, no traffic is told before any went through", async () => {
    const own = certPair('dockerd')
    const dockerd = tls.createServer({ key: own.key, cert: own.cert }, s => { s.on('error', () => {}); s.pipe(s) })
    await new Promise<void>(r => dockerd.listen(0, '127.0.0.1', r)); closers.push(() => dockerd.close())
    const w = await web({ resolve: async () => ({ host: '127.0.0.1', port: (dockerd.address() as net.AddressInfo).port }) })
    const s = await connect(await (await gateway(w.path)).port(), 'a-docker.x.test')
    expect(await says(s, 'hi')).toBe('hi')
    expect(s.getPeerCertificate().subject.CN).toBe('dockerd')
    expect([w.asked('resolve'), w.asked('traffic')]).toEqual([[{ sni: 'a-docker.x.test', ip: null, through: true, certificate: null }], []])
  })
  it('nowhere: the connection is closed', async () => {
    const w = await web(), g = await gateway(w.path)
    await ends(await connect(await g.port(), 'none-tcp.x.test'))
    expect(g.said).toContain('none-tcp.x.test: no such address')
  })
  it('the client leaves while its sandbox wakes: the web hears of it', async () => {
    let gone: AbortSignal | undefined
    const w = await web({ resolve: (_, signal) => { gone = signal; return new Promise(() => {}) } })
    const s = await connect(await (await gateway(w.path)).port(), 'a-db-tcp.x.test')
    await vi.waitFor(() => expect(gone).toBeDefined())
    expect(gone!.aborted).toBe(false)
    s.destroy()
    await vi.waitFor(() => expect(gone!.aborted).toBe(true))
  })
  it('closed: nobody gets in, and what is open ends', async () => {
    const target = await echo()
    const w = await web({ resolve: async () => ({ host: '127.0.0.1', port: target }) })
    const port = await (await gateway(w.path)).port()
    const s = await connect(port, 'a-db-tcp.x.test')
    expect(await says(s, 'hi')).toBe('hi')
    w.is.closed = true
    await ends(s)
    const before = w.asked('resolve').length
    await expect(connect(port, 'a-db-tcp.x.test')).rejects.toThrow()
    expect(w.asked('resolve')).toHaveLength(before)
    w.is.closed = false
    await vi.waitFor(async () => expect(await says(await connect(port, 'a-db-tcp.x.test'), 'hi')).toBe('hi'))
  })
  it('in strict: p9m-login says first whether the certificate counts, and the web is asked with it; what came in without one ends', async () => {
    const target = await echo(), ca = certPair('the CA'), ann = certPair('ann', { cn: 'the CA', key: ca.key })
    const der = Buffer.from(ann.cert.replace(/-----[^-]+-----|\s/g, ''), 'base64').toString('base64')
    const w = await web({ resolve: async () => ({ host: '127.0.0.1', port: target }) })
    const asked: string[] = []
    let known = false
    const port = await (await gateway(w.path, async c => { asked.push(c); return known })).port()
    const before = await connect(port, 'a-db-tcp.x.test')
    expect(await says(before, 'hi')).toBe('hi')
    w.is.ca = ca.cert
    await ends(before)
    const were = w.asked('resolve').length
    await ends(await connect(port, 'a-db-tcp.x.test', ann))
    expect([asked, w.asked('resolve').length]).toEqual([[der], were])
    known = true
    expect(await says(await connect(port, 'a-db-tcp.x.test', ann), 'hi')).toBe('hi')
    expect(w.asked('resolve').at(-1)).toEqual({ sni: 'a-db-tcp.x.test', ip: '127.0.0.1', through: false, certificate: der })
  })
  it('it listens only once it has the certificate; another one after the web started again', async () => {
    const path = testSocket(), g = await gateway(path)
    await vi.waitFor(() => expect(g.said.join()).toContain('the web service does not answer'))
    expect(g.server()).toBeNull()
    const w = await web({}, path)
    const port = await g.port()
    const cn = async () => (await connect(port, 'a-tcp.x.test')).getPeerCertificate().subject.CN
    expect(await cn()).toBe('*.x.test')
    const other = certPair('*.other.test')
    w.is.pair = { key: other.key, cert: other.cert }
    await vi.waitFor(async () => expect(await cn()).toBe('*.other.test'))
    // Not at each look
    expect(w.asked('pair')).toHaveLength(2)
    expect(g.said.filter(l => /does not answer/.test(l))).toHaveLength(1)
  })
  it('the web is gone: what is open stays, a new connection gets nowhere; back again, all goes on', async () => {
    const target = await echo()
    const there = { resolve: async () => ({ host: '127.0.0.1', port: target }) }
    const w = await web(there), g = await gateway(w.path)
    const port = await g.port()
    const s = await connect(port, 'a-db-tcp.x.test')
    expect(await says(s, 'hi')).toBe('hi')
    w.stop()
    await vi.waitFor(() => expect(g.said.join()).toContain('the web service does not answer'))
    await ends(await connect(port, 'a-db-tcp.x.test'))
    // Not a wrong name, and the log does not say so
    expect(g.said.filter(l => l.startsWith('a-db-tcp.x.test: '))).toEqual([expect.not.stringContaining('no such address')])
    expect(await says(s, 'still here')).toBe('still here')
    const again = await web(there, w.path)
    again.is.pair = w.is.pair
    await vi.waitFor(() => expect(g.said).toContain('the web service answers again'))
    expect(await says(await connect(port, 'a-db-tcp.x.test'), 'hi')).toBe('hi')
    expect(await says(s, 'and here')).toBe('and here')
  })
})

describe("the web's socket for it", () => {
  const ask = (path: string, method: string, url: string, body = '') => new Promise<number>((resolve, reject) => {
    const req = http.request({ socketPath: path, method, path: url, agent: false }, res => { res.resume(); resolve(res.statusCode!) })
    req.on('error', reject)
    req.end(body)
  })
  it('its four calls and nothing else, in their form alone', async () => {
    const w = await web()
    const good = JSON.stringify({ sni: 'a-tcp.x.test', ip: null, through: false, certificate: 'TUlJ+/A=' })
    expect(await ask(w.path, 'POST', '/v1/resolve', good)).toBe(200)
    for (const [method, url] of [['GET', '/v1/state'], ['POST', '/v1/constructor'], ['POST', '/v1/resolve?x'], ['POST', '/sandboxes'], ['POST', '/v1/']] as const) expect(await ask(w.path, method, url, good), url).toBe(404)
    const right = { sni: 'a', ip: null, through: false, certificate: null }
    for (const args of [{}, { ...right, certificate: undefined }, { ...right, through: undefined }, { ...right, sni: 'a b' }, { ...right, sni: 'a\nb' }, { ...right, sni: 'x'.repeat(256) },
      { ...right, ip: 'evil' }, { ...right, through: 1 }, { ...right, certificate: 'a b' }, { ...right, certificate: 'x'.repeat(9000) }, { ...right, sandbox: 'p9m-a' }, []]) expect(await ask(w.path, 'POST', '/v1/resolve', JSON.stringify(args)), JSON.stringify(args)).toBe(400)
    for (const text of ['', '{', 'x'.repeat(20_000)]) expect(await ask(w.path, 'POST', '/v1/resolve', text)).toBe(400)
    expect(w.asked('resolve')).toHaveLength(1)
  })
  it('what went wrong there is in its log, and not in the answer', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const w = await web({ resolve: async () => { throw new Error('the reason') } })
    await expect(createGatewayClient({ path: w.path }).call('resolve', { sni: 'a', ip: null, through: false, certificate: null })).rejects.toThrow('the web service said 500 to resolve')
    expect(error.mock.calls.flat().join(' ')).toContain('the reason')
  })
})
