import { afterEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { Duplex } from 'node:stream'
import { createGatewayClient } from '../../../services/gateway/client'
import { runGateway } from '../../../services/gateway/main'
import { startGatewayServer } from '../../../services/gateway/server'
import type { GatewayApi, GatewayOps } from '../../../services/gateway/wire'
import { sealTo } from '../../../services/login/box'
import type { ForGateway, ForGatewayApi } from '../../../services/login/forGateway'
import { generateCertBundle } from '../../../services/tls'
import { certPair } from '../../helpers/certPair'
import { testSocket } from '../../helpers/testSocket'

const closers: Array<() => void> = []
/** The certificates a client of this test may be shown: it trusts these and no other. Of two with one name, only the last */
const shown: string[] = []
afterEach(() => { while (closers.length) closers.pop()!(); shown.length = 0; vi.restoreAllMocks() })

const idOf = (p: { cert: string }) => crypto.createHash('sha256').update(p.cert).digest('hex')
type Web = { [K in keyof GatewayOps]: (args: GatewayOps[K]['in'], signal?: AbortSignal) => Promise<GatewayOps[K]['out']> }

/** A web that answers as told, on a real socket; what it was asked is in calls */
async function web(over: Partial<Web> = {}, path = testSocket()) {
  const calls: Array<[string, unknown]> = []
  const own = { ...certPair('*.x.test') }
  shown.push(own.cert)
  const is = { closed: false, ca: null as string | null, engineCa: null as string | null, pair: { key: own.key, cert: own.cert } }
  const ops: Web = {
    resolve: async () => null, engine: async () => null, traffic: async () => null,
    state: async () => ({ closed: is.closed, ca: is.ca, engineCa: is.engineCa, pair: idOf(is.pair) }), pair: async () => is.pair, ...over,
  }
  const api: GatewayApi = { call: (op, args, signal) => { calls.push([op, args]); return ops[op](args as never, signal) as never } }
  const server = await startGatewayServer({ path, api })
  const stop = () => { server.closeAllConnections(); server.close() }
  closers.push(stop)
  return { path, calls, is, stop, asked: (op: string) => calls.filter(([o]) => o === op).map(([, a]) => a) }
}
type Login = { counts?: (certificate: string) => Promise<boolean>; pass?: (args: ForGateway['pass']['in']) => Promise<string | null> }
async function gateway(path: string, { counts, pass }: Login = {}) {
  const login = async (op: string, args: never) => { const f = { counts: counts && ((a: { certificate: string }) => counts(a.certificate)), pass }[op]; if (!f) throw new Error('nobody asks'); return f(args) }
  const said: string[] = []
  const g = runGateway({ web: createGatewayClient({ path }), login: { call: login as ForGatewayApi['call'] }, host: async () => '127.0.0.1', port: 0, everyMs: 20, log: l => { said.push(l) } })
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
  const s = tls.connect({ port, host: '127.0.0.1', servername, ca: shown, ...own })
  s.on('error', () => {})
  closers.push(() => s.destroy())
  await new Promise<void>((resolve, reject) => { s.once('secureConnect', resolve); s.once('close', () => reject(new Error('closed'))) })
  return s
}
/** One that says in TLS that it has no more to send, and leaves the connection under it open: as Go's, so `docker exec -i` */
async function connectAsDocker(port: number, servername: string, own: { cert: string; key: string }) {
  const under = net.connect(port, '127.0.0.1').on('error', () => {})
  closers.push(() => under.destroy())
  const socket = new Duplex({ read() { under.resume() }, write(c, _e, cb) { under.write(c, cb) }, final(cb) { cb() }, destroy(e, cb) { under.destroy(); cb(e) } })
  under.on('data', c => { if (!socket.push(c)) under.pause() }).on('end', () => socket.push(null)).on('close', () => { if (!under.readableEnded) socket.destroy() })
  const s = tls.connect({ socket, servername, ca: shown, ...own }).on('error', () => {})
  await new Promise<void>((resolve, reject) => { s.once('secureConnect', resolve); s.once('close', () => reject(new Error('closed'))) })
  return s
}
/** A tunnel as the sandboxes' (frp): as soon as one way has ended, it closes both */
async function tunnel(to: number) {
  const s = net.createServer({ allowHalfOpen: true }, a => {
    const b = net.connect({ port: to, host: '127.0.0.1', allowHalfOpen: true })
    for (const [from, on] of [[a, b], [b, a]]) from.on('error', () => {}).on('data', d => { if (!on.write(d)) { from.pause(); on.once('drain', () => from.resume()) } }).on('end', () => { a.destroySoon(); b.destroySoon() }).on('close', () => on.destroySoon())
  })
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
  return { port: (s.address() as net.AddressInfo).port, open: () => new Promise<number>((resolve, reject) => { s.getConnections((e, n) => { if (e) reject(e); else resolve(n) }) }) }
}
const MUCH = Buffer.alloc(3_000_000, 'x')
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
    const own = certPair('a-docker.x.test')
    shown.push(own.cert)
    const dockerd = tls.createServer({ key: own.key, cert: own.cert }, s => { s.on('error', () => {}); s.pipe(s) })
    await new Promise<void>(r => dockerd.listen(0, '127.0.0.1', r)); closers.push(() => dockerd.close())
    const w = await web({ resolve: async () => ({ host: '127.0.0.1', port: (dockerd.address() as net.AddressInfo).port }) })
    const s = await connect(await (await gateway(w.path)).port(), 'a-docker.x.test')
    expect(await says(s, 'hi')).toBe('hi')
    expect(s.getPeerCertificate().subject.CN).toBe('a-docker.x.test')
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
    const port = await (await gateway(w.path, { counts: async c => { asked.push(c); return known } })).port()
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
  it("a sandbox's Docker by a client certificate, with strict off too: it goes on with the sandbox's own keys, which the web cannot read", async () => {
    // A dockerd as in a sandbox: only who has its own client certificate gets in
    const its = generateCertBundle('10.0.0.1', 'p9m-a')
    const dockerd = tls.createServer({ key: its.serverKey, cert: its.serverCert, ca: its.caCert, requestCert: true, rejectUnauthorized: true, allowHalfOpen: true }, s => {
      s.on('error', () => {})
      s.write(`${s.getPeerCertificate().subject.CN}: `)
      s.once('data', d => { if (d.toString() === 'much') s.end(MUCH); else { s.write(d); s.pipe(s, { end: false }) } })
      // As `docker exec -i` with its input at an end: the answer comes after it
      s.on('end', () => setTimeout(() => s.end(', and the end'), 100))
    })
    await new Promise<void>(r => dockerd.listen(0, '127.0.0.1', r)); closers.push(() => dockerd.close())
    const at = await tunnel((dockerd.address() as net.AddressInfo).port)
    const ca = certPair('the CA'), ann = certPair('ann', { cn: 'the CA', key: ca.key }), stranger = certPair('ann')
    let opens = false, counts = true, keysFor = 'p9m-a', to = '', key = its.clientKey
    const w = await web({ engine: async ({ pass }) => {
      expect(pass).toBe('signed')
      return opens ? { host: '127.0.0.1', port: at.port, name: 'p9m-a', sealed: sealTo(to, keysFor, JSON.stringify({ ca: its.caCert, cert: its.clientCert, key, servername: 'not its own to say' })) } : null
    } })
    const g = await gateway(w.path, { counts: async () => counts, pass: async a => { to = a.to; return counts ? 'signed' : null } })
    const port = await g.port(), docker = (who?: { cert: string; key: string }) => connect(port, 'a-docker-tcp.x.test', who)
    // No CA yet: nobody
    await expect(docker(ann)).rejects.toThrow()
    w.is.engineCa = ca.cert
    await vi.waitFor(async () => { await docker(ann) })
    for (const who of [undefined, stranger]) { const s = await docker(who).catch(() => null); if (s) await ends(s) }
    expect(w.asked('resolve')).toEqual([])
    const asked = w.asked('engine').length
    counts = false
    await ends(await docker(ann))
    expect(w.asked('engine')).toHaveLength(asked)
    counts = true
    await ends(await docker(ann))
    expect(w.asked('engine').length).toBeGreaterThan(asked)
    opens = true
    const s = await connectAsDocker(port, 'a-docker-tcp.x.test', ann), said: string[] = []
    expect(s.getPeerCertificate().subject.CN).toBe('*.x.test')
    s.on('data', d => { said.push(d.toString()) })
    s.write('hi')
    await vi.waitFor(() => expect(said.join('')).toBe('p9m-client: hi'))
    s.end()
    await ends(s)
    expect(said.join('')).toBe('p9m-client: hi, and the end')
    // A long answer and then the end, to a client that reads slowly: all of it comes
    const slow = await docker(ann)
    let got = 0
    slow.on('data', d => { got += d.length; slow.pause(); setTimeout(() => slow.resume(), 1) })
    slow.write('much')
    await new Promise<void>(r => slow.once('end', r).once('close', r))
    expect(got).toBe('p9m-client: '.length + MUCH.length)
    // Sealed about another sandbox: it goes nowhere, and the gateway goes on
    keysFor = 'p9m-b'
    await ends(await docker(ann))
    keysFor = 'p9m-a'
    const again = await docker(ann)
    expect(await says(again, 'x')).toContain('p9m-client')
    // Keys that nobody can use: it ends, and the gateway goes on
    key = 'not a key'
    await ends(await docker(ann))
    key = its.clientKey
    const last = await docker(ann)
    expect(await says(last, 'x')).toContain('p9m-client')
    // Who has left leaves nothing open behind the gateway
    for (const c of [again, last]) c.destroy()
    await vi.waitFor(async () => expect(await at.open()).toBe(0))
    expect(g.said.join('\n')).not.toMatch(/PRIVATE KEY|BEGIN/)
  }, 30_000)
  it('it listens only once it has the certificate; another one after the web started again', async () => {
    const path = testSocket(), g = await gateway(path)
    await vi.waitFor(() => expect(g.said.join()).toContain('the web service does not answer'))
    expect(g.server()).toBeNull()
    const w = await web({}, path)
    const port = await g.port()
    const cn = async () => (await connect(port, 'a-tcp.x.test')).getPeerCertificate().subject.CN
    expect(await cn()).toBe('*.x.test')
    const other = certPair('a-tcp.x.test')
    shown.push(other.cert)
    w.is.pair = { key: other.key, cert: other.cert }
    await vi.waitFor(async () => expect(await cn()).toBe('a-tcp.x.test'))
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
    again.is.pair = w.is.pair; shown.pop()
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
