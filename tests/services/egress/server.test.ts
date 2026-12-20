import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import net from 'node:net'
import dgram from 'node:dgram'
import * as grpc from '@grpc/grpc-js'
import * as loader from '@grpc/proto-loader'
import packet from 'dns-packet'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-server-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

vi.mock('../../../services/egress/seen', async orig => {
  const real = await orig<typeof import('../../../services/egress/seen')>()
  return { ...real, namesFor: vi.fn(real.namesFor), noteRefused: vi.fn(real.noteRefused), noteConnection: vi.fn(real.noteConnection) }
})

const seen = await import('../../../services/egress/seen')
const { connectionLog, serveEgress, startEgressServer } = await import('../../../services/egress/server')
const { egressActive, egressOffWhy, egressStatus, egressStatusSettled, forgetGateways } = await import('../../../services/egress/gateways')
const { writeState } = await import('../../../services/executor/egressFiles')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const S = 'p9m-a', T = 'p9m-b'
const compose = (ip: string, subnet: string) =>
  `services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: ${ip} }\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: ${subnet}\n`
const put = (name: string, ip: string, subnet = '10.213.0.16/28') => {
  fs.mkdirSync(path.join(root, 'sandboxes', 'admin', name), { recursive: true })
  fs.writeFileSync(path.join(root, 'sandboxes', 'admin', name, 'docker-compose.yml'), compose(ip, subnet))
  forgetSandboxDir()
  forgetGateways()
}
const user = (host: string) => ({ host, by: 'alice', role: 'user' as const, at: '2026-12-01T00:00:00.000Z' })

const proto = (f: string) => grpc.loadPackageDefinition(loader.loadSync(path.join(__dirname, '../../../services/egress/proto', f), { keepCase: true, longs: Number, defaults: true })) as any
const auth = proto('authz.proto').envoy.service.auth.v3
const als = proto('als.proto').envoy.service.accesslog.v3

const lookup = vi.fn(async (_host: string): Promise<string[]> => [])
let servers: Awaited<ReturnType<typeof serveEgress>>
let checkClient: any
let logClient: any

beforeAll(async () => {
  servers = await serveEgress('127.0.0.1', { authz: 0, log: 0, inside: 0, dns: 0 }, { lookup, resolve: async q => upstream(q), limits: { lookupTtlMs: 0 } })
  checkClient = new auth.Authorization(`127.0.0.1:${servers.ports.authz}`, grpc.credentials.createInsecure())
  logClient = new als.AccessLogService(`127.0.0.1:${servers.ports.log}`, grpc.credentials.createInsecure())
})
afterAll(async () => { checkClient?.close(); logClient?.close(); await servers?.close() })

beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  seen.forget(S); seen.forget(T)
  put(S, '127.0.0.1')
  put(T, '10.214.1.1', '10.213.0.32/28')
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [user('allowed.example.com'), user('8.8.4.4')] })
  writeState(T, { mode: 'block', baseList: false, gateway: true, entries: [user('other.example.com'), user('1.1.1.1')] })
  lookup.mockReset().mockResolvedValue([])
  vi.mocked(seen.noteRefused).mockClear()
  vi.mocked(seen.noteConnection).mockClear()
  vi.mocked(seen.namesFor).mockClear()
})
afterEach(() => vi.restoreAllMocks())

function upstream(q: Buffer): Buffer {
  const p = packet.decode(q)
  return packet.encode({ type: 'response', id: p.id, questions: p.questions, answers: [{ name: p.questions![0].name, type: 'A', ttl: 60, data: '93.184.216.34' }] })
}

const check = (ip: string, port: number, sni = ''): Promise<number> => new Promise((resolve, reject) => {
  checkClient.Check({ attributes: {
    source: { address: { socket_address: { address: '10.213.0.24', port_value: 40000 } } },
    destination: { address: { socket_address: { address: ip, port_value: port } } },
    ...(sni ? { tls_session: { sni } } : {}),
  } }, (err: Error | null, res: { status: { code: number } }) => err ? reject(err) : resolve(res.status.code))
})

describe('ext_authz', () => {
  it("a known gateway gets its own sandbox's rules", async () => {
    expect(await check('8.8.4.4', 443)).toBe(0)
    // the other sandbox's entry is not ours
    expect(await check('1.1.1.1', 443)).toBe(7)
  })
  it('an unknown peer is refused', async () => {
    put(S, '10.214.1.0')
    expect(await check('8.8.4.4', 443)).toBe(7)
  })
  it('two compose files with our address: refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    put(T, '127.0.0.1')
    expect(await check('8.8.4.4', 443)).toBe(7)
  })
  it('an exception inside refuses', async () => {
    vi.mocked(seen.namesFor).mockImplementationOnce(() => { throw new Error('boom') })
    expect(await check('8.8.4.4', 443)).toBe(7)
  })
  it('a TLS name not yet seen: looked up once, then asked again', async () => {
    lookup.mockResolvedValue(['93.184.216.34'])
    expect(await check('93.184.216.34', 443, 'allowed.example.com')).toBe(0)
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith('allowed.example.com')
    // remembered: not looked up again
    expect(await check('93.184.216.34', 443, 'allowed.example.com')).toBe(0)
    expect(lookup).toHaveBeenCalledTimes(1)
  })
  it('a TLS name that does not resolve to the address: refused after one lookup', async () => {
    lookup.mockResolvedValue(['1.2.3.4'])
    expect(await check('93.184.216.34', 443, 'allowed.example.com')).toBe(7)
    expect(lookup).toHaveBeenCalledTimes(1)
  })
  it('a lookup that fails refuses', async () => {
    lookup.mockRejectedValue(new Error('ENOTFOUND'))
    expect(await check('93.184.216.34', 443, 'allowed.example.com')).toBe(7)
  })
  it('a refusal reaches noteRefused, with the TLS name or the address, and the port', async () => {
    expect(await check('203.0.113.9', 8443, 'Not.Allowed.example')).toBe(7)
    expect(seen.noteRefused).toHaveBeenCalledWith(S, { host: 'not.allowed.example', port: 8443 }, 'not-allowed')
    expect(await check('203.0.113.9', 22)).toBe(7)
    expect(seen.noteRefused).toHaveBeenLastCalledWith(S, { host: '203.0.113.9', port: 22 }, 'not-allowed')
    expect(await check('192.168.1.1', 80)).toBe(7)
    expect(seen.noteRefused).toHaveBeenLastCalledWith(S, { host: '192.168.1.1', port: 80 }, 'private')
  })
  it('garbage: refused', async () => {
    expect(await check('not-an-ip', 443)).toBe(7)
    const code = await new Promise<number>((resolve, reject) => checkClient.Check({}, (e: Error | null, r: { status: { code: number } }) => e ? reject(e) : resolve(r.status.code)))
    expect(code).toBe(7)
  })
})

describe('the connection log', () => {
  const entry = (ip: string, port: number, received: number, sent: number, upstream = true) => ({
    common_properties: {
      downstream_remote_address: { socket_address: { address: '10.213.0.24', port_value: 40000 } },
      downstream_local_address: { socket_address: { address: ip, port_value: port } },
      ...(upstream ? { upstream_remote_address: { socket_address: { address: ip, port_value: port } } } : {}),
    },
    connection_properties: { received_bytes: received, sent_bytes: sent },
  })
  const send = (entries: object[]) => new Promise<void>((resolve, reject) => {
    const call = logClient.StreamAccessLogs((err: Error | null) => err ? reject(err) : resolve())
    call.write({ tcp_logs: { log_entry: entries } })
    call.end()
  })

  it('each connection: bytes, and the name remembered for the address, or the address', async () => {
    seen.rememberNames(S, 'allowed.example.com', ['93.184.216.34'])
    await send([entry('93.184.216.34', 443, 100, 2000), entry('8.8.4.4', 53, 5, 6)])
    expect(seen.noteConnection).toHaveBeenCalledWith(S, { host: 'allowed.example.com', port: 443, sent: 100, received: 2000 })
    expect(seen.noteConnection).toHaveBeenCalledWith(S, { host: '8.8.4.4', port: 53, sent: 5, received: 6 })
  })
  it('huge and zero byte counts', async () => {
    await send([entry('8.8.4.4', 443, 2 ** 60, 0)])
    expect(seen.noteConnection).toHaveBeenCalledWith(S, { host: '8.8.4.4', port: 443, sent: 2 ** 60, received: 0 })
    const [d] = seen.destinationsOf(S)
    expect(d).toMatchObject({ host: '8.8.4.4', port: 443, received: 0, connections: 1 })
    expect(Number.isSafeInteger(d.sent)).toBe(true)
  })
  it('a connection that never reached the outside is no destination', async () => {
    await send([entry('203.0.113.9', 443, 10, 0, false)])
    expect(seen.noteConnection).not.toHaveBeenCalled()
  })
  it("an unknown peer's log is refused and not kept", async () => {
    put(S, '10.214.1.0')
    await expect(send([entry('8.8.4.4', 443, 1, 1)])).rejects.toThrow()
    expect(seen.noteConnection).not.toHaveBeenCalled()
  })
  it('an open connection: listed when it connects, its bytes every minute, as they arrive over gRPC', async () => {
    const at = (type: string, received: number, sent: number) =>
      ({ ...entry('8.8.4.4', 443, received, sent), common_properties: { ...entry('8.8.4.4', 443, 0, 0).common_properties, stream_id: 'c1', access_log_type: type } })
    await send([at('TcpUpstreamConnected', 0, 0)])
    expect(seen.destinationsOf(S)).toEqual([expect.objectContaining({ host: '8.8.4.4', port: 443, connections: 1, sent: 0, received: 0 })])
    await send([at('TcpPeriodic', 100, 2000)])
    await send([at('TcpConnectionEnd', 150, 2500)])
    expect(seen.destinationsOf(S)).toEqual([expect.objectContaining({ connections: 1, sent: 150, received: 2500 })])
  })
})

describe('connectionLog: one connection over its entries', () => {
  const STALE = 150_000
  let now = 0
  const make = (limits: Partial<{ openPerSandbox: number; openConnections: number }> = {}) =>
    connectionLog({ openPerSandbox: 100, openConnections: 1000, openStaleMs: STALE, ...limits }, () => now)
  const e = (id: string | undefined, type: string | number | undefined, received: number, sent: number, ip = '8.8.4.4', upstream = true) => ({
    common_properties: {
      ...(upstream ? { upstream_remote_address: { socket_address: { address: ip, port_value: 443 } } } : {}),
      ...(id !== undefined ? { stream_id: id } : {}),
      ...(type !== undefined ? { access_log_type: type } : {}),
    },
    connection_properties: { received_bytes: received, sent_bytes: sent },
  })
  const total = () => seen.destinationsOf(S).reduce((t, d) => ({ connections: t.connections + d.connections, sent: t.sent + d.sent, received: t.received + d.received }), { connections: 0, sent: 0, received: 0 })
  beforeEach(() => { now = 1_000_000 })

  it('counts once at connected; the periodic entries add what is new; the sums are the end totals', () => {
    const log = make()
    log.logged(S, e('a', 'TcpUpstreamConnected', 10, 0))
    expect(total()).toEqual({ connections: 1, sent: 10, received: 0 })
    log.logged(S, e('a', 'TcpPeriodic', 110, 2000))
    log.logged(S, e('a', 'TcpPeriodic', 110, 2000))
    log.logged(S, e('a', 'TcpPeriodic', 300, 5000))
    log.logged(S, e('a', 'TcpConnectionEnd', 310, 5100))
    expect(total()).toEqual({ connections: 1, sent: 310, received: 5100 })
    expect(vi.mocked(seen.noteConnection).mock.calls.filter(([, c]) => c.opened !== false)).toHaveLength(1)
    expect(log.open()).toBe(0)
  })
  it('each periodic entry moves when it was last seen', () => {
    const log = make()
    vi.useFakeTimers({ now: Date.parse('2026-12-01T10:00:00Z') })
    try {
      log.logged(S, e('a', 'TcpUpstreamConnected', 0, 0))
      vi.setSystemTime(Date.parse('2026-12-01T11:00:00Z'))
      log.logged(S, e('a', 'TcpPeriodic', 0, 0))
      expect(seen.destinationsOf(S)[0]).toMatchObject({ first: '2026-12-01T10:00:00.000Z', last: '2026-12-01T11:00:00.000Z', connections: 1 })
    } finally { vi.useRealTimers() }
  })
  it('an end without a connected entry counts once, with all its bytes', () => {
    const log = make()
    log.logged(S, e('b', 'TcpConnectionEnd', 7, 8))
    expect(total()).toEqual({ connections: 1, sent: 7, received: 8 })
  })
  it('a periodic entry without a connected one before it counts the connection once', () => {
    const log = make()
    log.logged(S, e('b', 'TcpPeriodic', 7, 8))
    log.logged(S, e('b', 'TcpConnectionEnd', 9, 10))
    expect(total()).toEqual({ connections: 1, sent: 9, received: 10 })
  })
  it('an unknown type, or none, is taken for the end', () => {
    const log = make()
    log.logged(S, e('c', 'TcpUpstreamConnected', 1, 1))
    log.logged(S, e('c', 99, 5, 6))
    log.logged(S, e('d', undefined, 2, 3))
    expect(total()).toEqual({ connections: 2, sent: 7, received: 9 })
    expect(log.open()).toBe(0)
  })
  it('a second end, or an entry after the end, adds nothing', () => {
    const log = make()
    log.logged(S, e('a', 'TcpUpstreamConnected', 1, 1))
    log.logged(S, e('a', 'TcpConnectionEnd', 5, 5))
    log.logged(S, e('a', 'TcpConnectionEnd', 5, 5))
    log.logged(S, e('a', 'TcpPeriodic', 9, 9))
    log.logged(S, e('b', 'TcpConnectionEnd', 3, 3))
    log.logged(S, e('b', 'TcpUpstreamConnected', 0, 0))
    expect(total()).toEqual({ connections: 2, sent: 8, received: 8 })
    expect(log.open()).toBe(0)
  })
  it('bytes that go back (never from Envoy) add nothing', () => {
    const log = make()
    log.logged(S, e('a', 'TcpPeriodic', 100, 100))
    log.logged(S, e('a', 'TcpPeriodic', 50, 50))
    log.logged(S, e('a', 'TcpConnectionEnd', 120, 120))
    expect(total()).toEqual({ connections: 1, sent: 120, received: 120 })
  })
  it('without an id: only the end counts, as before', () => {
    const log = make()
    log.logged(S, e(undefined, 'TcpUpstreamConnected', 1, 1))
    log.logged(S, e(undefined, 'TcpPeriodic', 2, 2))
    log.logged(S, e(undefined, 'TcpConnectionEnd', 3, 3))
    expect(total()).toEqual({ connections: 1, sent: 3, received: 3 })
  })
  it('keeps the name the connection was first listed under', () => {
    const log = make()
    seen.rememberNames(S, 'allowed.example.com', ['93.184.216.34'])
    log.logged(S, e('a', 'TcpUpstreamConnected', 1, 1, '93.184.216.34'))
    seen.rememberNames(S, 'other.example.com', ['93.184.216.34'])
    log.logged(S, e('a', 'TcpConnectionEnd', 4, 4, '93.184.216.34'))
    expect(seen.destinationsOf(S)).toEqual([expect.objectContaining({ host: 'allowed.example.com', connections: 1, sent: 4, received: 4 })])
  })
  it('a connection never reached the outside: nothing, and nothing kept', () => {
    const log = make()
    log.logged(S, e('a', 'TcpPeriodic', 5, 0, '8.8.4.4', false))
    expect(seen.noteConnection).not.toHaveBeenCalled()
    expect(log.open()).toBe(0)
  })
  it('the connections are kept per sandbox: the same id in another counts there', () => {
    const log = make()
    log.logged(S, e('a', 'TcpUpstreamConnected', 1, 1))
    log.logged(T, e('a', 'TcpUpstreamConnected', 1, 1, '1.1.1.1'))
    expect(log.open()).toBe(2)
  })
  it('a connection not heard of for longer than the stale time is forgotten', () => {
    const log = make()
    log.logged(S, e('a', 'TcpUpstreamConnected', 1, 1))
    now += STALE / 2
    log.logged(S, e('b', 'TcpUpstreamConnected', 1, 1))
    expect(log.open()).toBe(2)
    now += STALE / 2 + 1
    log.logged(S, e('b', 'TcpPeriodic', 2, 2))
    expect(log.open()).toBe(1)
    now += STALE + 1
    log.logged(T, e('x', 'TcpConnectionEnd', 1, 1, '1.1.1.1'))
    expect(log.open()).toBe(0)
  })
  it('over the cap, per sandbox or in all, a connection is counted when it ends, as before', () => {
    const log = make({ openPerSandbox: 2, openConnections: 3 })
    for (const id of ['a', 'b', 'c']) log.logged(S, e(id, 'TcpUpstreamConnected', 1, 1))
    expect(log.open()).toBe(2)
    log.logged(T, e('x', 'TcpUpstreamConnected', 1, 1, '1.1.1.1'))
    log.logged(T, e('y', 'TcpUpstreamConnected', 1, 1, '1.1.1.1'))
    expect(log.open()).toBe(3)
    expect(total()).toEqual({ connections: 2, sent: 2, received: 2 })
    log.logged(S, e('c', 'TcpPeriodic', 5, 5))
    log.logged(S, e('c', 'TcpConnectionEnd', 9, 9))
    expect(total()).toEqual({ connections: 3, sent: 11, received: 11 })
  })
  it('an id longer than Envoy gives is no id: only the end counts', () => {
    const log = make()
    log.logged(S, e('x'.repeat(10_000), 'TcpUpstreamConnected', 1, 1))
    expect(log.open()).toBe(0)
    log.logged(S, e('x'.repeat(10_000), 'TcpConnectionEnd', 2, 2))
    expect(total()).toEqual({ connections: 1, sent: 2, received: 2 })
  })
})

describe('DNS over UDP and TCP', () => {
  const q = (name: string) => packet.encode({ type: 'query', id: 4242, flags: packet.RECURSION_DESIRED, questions: [{ name, type: 'A', class: 'IN' }] })
  const udp = (b: Buffer) => new Promise<Buffer | null>(resolve => {
    const s = dgram.createSocket('udp4')
    const t = setTimeout(() => { s.close(); resolve(null) }, 500)
    s.on('message', m => { clearTimeout(t); s.close(); resolve(m) })
    s.send(b, servers.ports.dns, '127.0.0.1')
  })
  const tcp = (b: Buffer) => new Promise<Buffer | null>(resolve => {
    const c = net.connect(servers.ports.dns, '127.0.0.1', () => { const len = Buffer.alloc(2); len.writeUInt16BE(b.length); c.write(Buffer.concat([len, b])) })
    let got = Buffer.alloc(0)
    const t = setTimeout(() => { c.destroy(); resolve(null) }, 500)
    c.on('data', d => {
      got = Buffer.concat([got, d])
      if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) { clearTimeout(t); c.destroy(); resolve(got.subarray(2, 2 + got.readUInt16BE(0))) }
    }).on('error', () => {})
  })

  it('answers over UDP', async () => {
    expect(packet.decode((await udp(q('allowed.example.com')))!).answers![0]).toMatchObject({ data: '93.184.216.34' })
    expect((packet.decode((await udp(q('nope.example.org')))!) as unknown as { rcode: string }).rcode).toBe('REFUSED')
    expect(await udp(Buffer.from('junk'))).toBeNull()
  })
  it('answers over TCP', async () => {
    expect(packet.decode((await tcp(q('allowed.example.com')))!).answers![0]).toMatchObject({ data: '93.184.216.34' })
    expect((packet.decode((await tcp(q('nope.example.org')))!) as unknown as { rcode: string }).rcode).toBe('REFUSED')
  })
  it('an unknown peer gets no answer', async () => {
    put(S, '10.214.1.0')
    expect(await udp(q('allowed.example.com'))).toBeNull()
    expect(await tcp(q('allowed.example.com'))).toBeNull()
  })
})

describe('the inside page is served', () => {
  it('on its port', async () => {
    const res = await fetch(`http://127.0.0.1:${servers.ports.inside}/requests`)
    expect(res.status).toBe(200)
  })
})

describe('startEgressServer', () => {
  const v144 = async () => '1.44'
  const inspect = (ip?: string) => async (): Promise<{ NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> } }> => ({ NetworkSettings: { Networks: ip ? { 'egress-net': { IPAddress: ip } } : { 'traefik-net': { IPAddress: '172.18.0.5' } } } })

  it('not on egress-net: inactive, one warning, nothing listens', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn()
    await startEgressServer({ apiVersion: v144, inspect: inspect(), serve })
    expect(egressActive()).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(serve).not.toHaveBeenCalled()
    expect(egressOffWhy()).toMatch(/not on the egress-net network.*docker-compose\.yml.*docker compose up -d/)
  })
  it('on egress-net at another address than EGRESS_NET gives us: the same', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn()
    await startEgressServer({ apiVersion: v144, inspect: inspect('10.214.0.9'), serve })
    expect(egressActive()).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(serve).not.toHaveBeenCalled()
    expect(egressOffWhy()).toMatch(/at 10\.214\.0\.9, not at 10\.214\.0\.2/)
  })
  it('EGRESS_FIREWALL=off: inactive, nothing listens', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    const serve = vi.fn()
    try { await startEgressServer({ apiVersion: v144, inspect: inspect('10.214.0.2'), serve }) } finally { vi.stubEnv('EGRESS_FIREWALL', '') }
    expect(egressActive()).toBe(false)
    expect(serve).not.toHaveBeenCalled()
  })
  it('a bad EGRESS_NET: inactive, nothing listens (its warning comes from configWarnings)', async () => {
    vi.stubEnv('EGRESS_NET', '192.168')
    const serve = vi.fn()
    try { await startEgressServer({ apiVersion: v144, inspect: inspect('192.168.0.2'), serve }) } finally { vi.stubEnv('EGRESS_NET', '') }
    expect(egressActive()).toBe(false)
    expect(serve).not.toHaveBeenCalled()
  })
  it('Docker Engine older than 25.0 (API 1.43): inactive, nothing listens, a warning naming the version', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn()
    await startEgressServer({ apiVersion: async () => '1.43', inspect: inspect('10.214.0.2'), serve })
    expect(egressActive()).toBe(false)
    expect(serve).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/API 1\.43.*25\.0.*nothing the sandboxes send out is filtered/)
    expect(egressOffWhy()).toMatch(/^Docker's API 1\.43 is older than Docker Engine 25\.0/)
  })
  it('an engine that cannot be asked: goes on as if new enough (a gateway that cannot start fails loudly; off would open it)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    await startEgressServer({ apiVersion: async () => { throw new Error('no daemon') }, inspect: inspect('10.214.0.2'), serve })
    expect(egressActive()).toBe(true)
  })
  // I1: an error asking Docker about our own container is no answer: never read as "not on egress-net"
  const fast = { timeoutMs: 100, tries: 3, pauseMs: 1 }
  it('Docker does not answer about our own container, every try: pending (not off), nothing listens, said in the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn()
    const inspectFails = vi.fn(async () => { throw new Error('connect ECONNREFUSED /var/run/docker.sock') })
    await startEgressServer({ apiVersion: v144, inspect: inspectFails, serve, asking: fast })
    expect(inspectFails).toHaveBeenCalledTimes(3)
    expect(egressStatus()).toBe('pending')
    expect(egressActive()).toBe(false)
    expect(serve).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(egressOffWhy()).toMatch(/not ready: .*Docker did not answer/)
    expect(error.mock.calls.map(c => String(c[0])).join('\n')).toMatch(/not ready/)
  })
  it('a self-inspect that hangs is given up after its timeout (the migrations wait for the start): pending', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const serve = vi.fn()
    const t = Date.now()
    await startEgressServer({ apiVersion: v144, inspect: () => new Promise(() => {}), serve, asking: fast })
    expect(Date.now() - t).toBeLessThan(3000)
    expect(egressStatus()).toBe('pending')
    expect(serve).not.toHaveBeenCalled()
  })
  it('an engine version question that hangs is given up too, and taken for no answer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    await startEgressServer({ apiVersion: () => new Promise(() => {}), inspect: inspect('10.214.0.2'), serve, asking: fast })
    expect(egressStatus()).toBe('active')
  })
  it('Docker answers at a later try: active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let n = 0
    const flaky = async () => { if (++n < 3) throw new Error('socket hang up'); return inspect('10.214.0.2')() }
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    await startEgressServer({ apiVersion: v144, inspect: flaky, serve, asking: fast })
    expect(egressStatus()).toBe('active')
    expect(serve).toHaveBeenCalledWith('10.214.0.2')
  })
  it('Docker says there is no such container (not run in Docker): off with the warning, not pending', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn()
    await startEgressServer({ apiVersion: v144, inspect: async () => { throw Object.assign(new Error('no such container'), { statusCode: 404 }) }, serve, asking: fast })
    expect(egressStatus()).toBe('off')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(serve).not.toHaveBeenCalled()
    expect(egressOffWhy()).toMatch(/does not run in a container/)
  })
  it('a successful inspect without egress-net (an old docker-compose.yml): off for the run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await startEgressServer({ apiVersion: v144, inspect: inspect(), serve: vi.fn(), asking: fast })
    expect(egressStatus()).toBe('off')
  })
  it('a create in the start window waits for its answer (I2)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let answer!: () => void
    const slow = () => new Promise<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>(r => { answer = () => r({ NetworkSettings: { Networks: { 'egress-net': { IPAddress: '10.214.0.2' } } } }) })
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    const start = startEgressServer({ apiVersion: v144, inspect: slow, serve, asking: { timeoutMs: 5000 } })
    await new Promise(r => setTimeout(r, 10))
    expect(egressStatus()).toBe('pending')
    const create = egressStatusSettled(5000)
    answer()
    expect(await create).toBe('active')
    await start
  })
  it('the firewall active and HOST_ADDRESSES empty: a warning saying what it means and what to do (I4)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    vi.stubEnv('HOST_ADDRESSES', '')
    try { await startEgressServer({ apiVersion: v144, inspect: inspect('10.214.0.2'), serve }) } finally { vi.stubEnv('HOST_ADDRESSES', '') }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/HOST_ADDRESSES is empty: the host's own public addresses .* ordinary addresses.*setup\.sh/)
    warn.mockClear()
    vi.stubEnv('HOST_ADDRESSES', '203.0.113.7')
    try { await startEgressServer({ apiVersion: v144, inspect: inspect('10.214.0.2'), serve }) } finally { vi.stubEnv('HOST_ADDRESSES', '') }
    expect(warn).not.toHaveBeenCalled()
    // Off: nothing to warn about
    await startEgressServer({ apiVersion: v144, inspect: inspect(), serve })
    expect(warn.mock.calls.map(c => String(c[0])).join('\n')).not.toMatch(/HOST_ADDRESSES/)
  })
  it('on egress-net: listens on that address only, and is active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const serve = vi.fn(async () => ({ ports: { authz: 1, log: 2, inside: 3, dns: 4 }, close: async () => {} }))
    await startEgressServer({ apiVersion: v144, inspect: inspect('10.214.0.2'), serve })
    expect(serve).toHaveBeenCalledWith('10.214.0.2')
    expect(egressActive()).toBe(true)
  })
})
