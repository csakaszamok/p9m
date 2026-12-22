import dgram from 'node:dgram'
import dns from 'node:dns'
import net from 'node:net'
import path from 'node:path'
import * as grpc from '@grpc/grpc-js'
import * as loader from '@grpc/proto-loader'
import { normalName } from './addresses'
import { decide, type Connection } from './decide'
import { MAX_QUERY, answer, refused, truncated, udpLimit } from './dns'
import { LOG_EVERY_S, PORTS } from './envoyConfig'
import { egressNet, egressStartBegins, egressStartEnds, egressStatus, firewallOn, offBecause, sandboxAt } from './gateways'
import { egressEngineWarning, hostAddressesWarning } from '../configWarnings'
import { executor, systemCaller } from '../executor'
import { insideServer } from './inside'
import { namesFor, noteConnection, noteRefused, rememberNames } from './seen'
import { serverRanges } from './ranges'
import { policyOf } from './settings'

/**
 * Purgatorium's side of the gateways, on its address on egress-net only: the decision for every connection (gRPC
 * ext_authz), the connection log (gRPC access log), DNS (UDP and TCP) and the page a sandbox sees. Everything here
 * comes from a gateway serving a sandbox that may be hostile: which sandbox asks is only the gateway's address, never
 * anything in what it sends; whatever fails refuses.
 */

export type EgressPorts = typeof PORTS
export interface EgressDeps {
  /** The addresses of a TLS name decide wants looked up again */
  lookup?: (host: string) => Promise<string[]>
  /** Asks the upstream resolver a DNS packet */
  resolve?: (q: Buffer) => Promise<Buffer>
  limits?: Partial<EgressLimits>
}

/**
 * Every budget is kept per gateway as well as in all, so that one sandbox cannot use up the others'. Over a limit the
 * answer is a refusal or a closed connection, never a pass.
 */
export interface EgressLimits {
  /** DNS answers in progress, in all and per gateway */
  dnsInFlight: number; dnsPerPeer: number
  /** DNS over TCP: connections in all and per gateway; idle time and whole life; questions waiting; answer bytes the client has not read */
  tcpConnections: number; tcpPerPeer: number; tcpIdleMs: number; tcpLifetimeMs: number; tcpWaiting: number; tcpUnread: number
  /** The inside page's connections, in all and per gateway */
  insideConnections: number; insidePerPeer: number
  /** ext_authz lookups in progress per sandbox; how long an answer, a failure included, is kept; how many are kept */
  lookupsPerSandbox: number; lookupTtlMs: number; lookupCache: number
  /** How long a failed lookup is kept: briefly, so that one sandbox's timeout holds nobody's lookups back for long */
  lookupFailMs: number
  /** Open connections the log follows, per sandbox and in all, and how long one not heard of is kept (connectionLog) */
  openPerSandbox: number; openConnections: number; openStaleMs: number
}
export const LIMITS: EgressLimits = {
  dnsInFlight: 1000, dnsPerPeer: 50,
  tcpConnections: 256, tcpPerPeer: 8, tcpIdleMs: 10_000, tcpLifetimeMs: 60_000, tcpWaiting: 4, tcpUnread: 128 * 1024,
  insideConnections: 256, insidePerPeer: 4,
  lookupsPerSandbox: 8, lookupTtlMs: 30_000, lookupCache: 10_000, lookupFailMs: 3000,
  // As many as a gateway holds open (envoyConfig's overload_manager); two missed minutes and a half: gone
  openPerSandbox: 10_000, openConnections: 100_000, openStaleMs: (2 * LOG_EVERY_S + 30) * 1000,
}
export interface EgressServers { ports: EgressPorts; close(): Promise<void> }
type SelfInspect = () => Promise<{ NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> } }>

const EGRESS_NETWORK = 'egress-net'
const ALLOW = { status: { code: 0 } }
// PERMISSION_DENIED: Envoy closes the connection
const DENY = { status: { code: 7 } }
const LOOKUP_MS = 1500
const MAX_LOG_ENTRIES = 1000
const EMPTY = Buffer.alloc(0)

const protoFile = (f: string) => path.join(process.cwd(), 'services', 'egress', 'proto', f)
const load = (f: string): any => grpc.loadPackageDefinition(loader.loadSync(protoFile(f), { keepCase: true, longs: Number, enums: String, defaults: false, oneofs: true }))

/** The peer's IPv4 address from grpc-js's "address:port" */
export function peerIp(peer: string): string | null {
  if (typeof peer !== 'string') return null
  const p = peer.replace(/^ipv4:/, '')
  const i = p.lastIndexOf(':')
  if (i <= 0) return null
  let host = p.slice(0, i).replace(/^\[(.*)\]$/, '$1')
  if (host.startsWith('::ffff:')) host = host.slice(7)
  return host
}

let resolver: dns.promises.Resolver | null = null
function defaultLookup(host: string): Promise<string[]> {
  resolver ??= new dns.promises.Resolver({ timeout: LOOKUP_MS, tries: 1 })
  return resolver.resolve4(host)
}

/** Counts per key (a gateway's address, a sandbox); take: false over the limit */
export function perKey(limit: number): { take(key: string): boolean; give(key: string): void } {
  const counts = new Map<string, number>()
  return {
    take(key) { const n = counts.get(key) ?? 0; if (n >= limit) return false; counts.set(key, n + 1); return true },
    give(key) { const n = (counts.get(key) ?? 1) - 1; if (n > 0) counts.set(key, n); else counts.delete(key) },
  }
}

type NameLookup = (sandbox: string, host: string) => Promise<string[] | null>

/**
 * The lookups decide asks for: one at a time per name (the others wait for it), the answer kept for a while, a
 * failure as an empty one, at most lookupsPerSandbox in progress per sandbox. null: over that, refused.
 */
function lookups(lookup: (host: string) => Promise<string[]>, l: EgressLimits): NameLookup {
  const cache = new Map<string, { at: number; ips: string[]; failed: boolean }>()
  const pending = new Map<string, Promise<{ ips: string[]; failed: boolean }>>()
  const running = perKey(l.lookupsPerSandbox)
  return async (sandbox, host) => {
    const now = Date.now()
    const hit = cache.get(host)
    if (hit && now - hit.at < (hit.failed ? l.lookupFailMs : l.lookupTtlMs) && now >= hit.at) return hit.ips
    const on = pending.get(host)
    if (on) return (await on).ips
    if (!running.take(sandbox)) return null
    const asked = (async () => {
      try {
        const ips = await lookup(host)
        return { ips: Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === 'string').slice(0, 64) : [], failed: false }
      } catch { return { ips: [] as string[], failed: true } }
    })()
    pending.set(host, asked)
    try {
      const { ips, failed } = await asked
      cache.delete(host)
      if (cache.size >= l.lookupCache) cache.delete(cache.keys().next().value!)
      cache.set(host, { at: Date.now(), ips, failed })
      return ips
    } finally {
      pending.delete(host)
      running.give(sandbox)
    }
  }
}

/** One connection's decision for the sandbox whose gateway asks; true: it passes. */
async function check(peer: string, req: unknown, lookup: NameLookup): Promise<boolean> {
  const name = sandboxAt(peerIp(peer) ?? '')
  if (!name) return false
  const a = (req as any)?.attributes
  const d = a?.destination?.address?.socket_address
  const ip = d?.address
  const port = d?.port_value
  const sni = typeof a?.tls_session?.sni === 'string' && a.tls_session.sni !== '' ? a.tls_session.sni : undefined
  const p = policyOf(name)
  const c: Connection = { ip, port, ...(sni !== undefined ? { sni } : {}), names: namesFor(name, ip) }
  let v = decide(c, p, new Date())
  if ('lookup' in v) {
    const ips = await lookup(name, v.lookup)
    // Too many lookups of this sandbox's in progress
    if (ips === null) return false
    if (ips.length) rememberNames(name, v.lookup, ips)
    c.names = namesFor(name, ip)
    c.looked = true
    v = decide(c, p, new Date())
  }
  if ('pass' in v && v.pass) return true
  if ('pass' in v) {
    const host = (sni !== undefined ? normalName(sni) : null) ?? c.names[c.names.length - 1] ?? ip
    noteRefused(name, { host, port }, v.reason)
  }
  return false
}

/** Envoy's TCP entries before a connection's end (access_log_type); any other, or none, is its end */
const BEFORE_END = new Set(['TcpUpstreamConnected', 'TcpPeriodic', 'TcpConnectionStart'])
/** Envoy's stream_id is a UUID; a longer one is no id */
const MAX_ID = 64

const bytes = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) && n > 0 ? n : 0 }

interface Open { host: string; port: number; sent: number; received: number; at: number }

/**
 * The connection log. Envoy logs a connection when it connects, every minute while it is open (with its bytes so far,
 * not since the last entry) and when it closes, each entry with the connection's stream_id. A connection counts once,
 * at its first entry; its bytes are added as they grow, so the sums are what its last entry says. Each destination is
 * listed under the name it got at its first entry, or the address. Without an id (Envoy always gives one) only the end
 * counts, with all its bytes. Followed per sandbox, at most openPerSandbox and openConnections in all: one over that
 * counts when it ends. One not heard of for openStaleMs (its gateway gone) is forgotten; so is, after as long, an
 * ended one's id, kept so that an entry after its end adds nothing.
 */
export function connectionLog(l: Pick<EgressLimits, 'openPerSandbox' | 'openConnections' | 'openStaleMs'>, now: () => number = Date.now) {
  // sandbox → id → its state or when it ended; the least recently heard of first
  const open = new Map<string, Map<string, Open>>()
  const ended = new Map<string, Map<string, number>>()
  let count = 0
  let swept = -Infinity
  const sweep = (t: number) => {
    if (t - swept < l.openStaleMs / 10) return
    swept = t
    for (const [name, conns] of open) {
      for (const [id, c] of conns) { if (t - c.at <= l.openStaleMs) break; conns.delete(id); count-- }
      if (!conns.size) open.delete(name)
    }
    for (const [name, ids] of ended) {
      for (const [id, at] of ids) { if (t - at <= l.openStaleMs) break; ids.delete(id) }
      if (!ids.size) ended.delete(name)
    }
  }
  const end = (name: string, id: string, t: number) => {
    const ids = ended.get(name) ?? new Map<string, number>()
    ended.set(name, ids)
    ids.set(id, t)
    if (ids.size > l.openPerSandbox) ids.delete(ids.keys().next().value!)
  }

  function logged(name: string, e: unknown): void {
    const x = e as any
    const common = x?.common_properties
    const up = common?.upstream_remote_address?.socket_address
    // Never connected (refused, failed, or not yet): no destination
    if (!up || typeof up.address !== 'string' || up.address === '') return
    const port = up.port_value
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    const last = !(typeof common.access_log_type === 'string' && BEFORE_END.has(common.access_log_type))
    const id = typeof common.stream_id === 'string' && common.stream_id !== '' && common.stream_id.length <= MAX_ID ? common.stream_id : null
    const sent = bytes(x?.connection_properties?.received_bytes)
    const received = bytes(x?.connection_properties?.sent_bytes)
    const hostOf = () => { const names = namesFor(name, up.address); return names[names.length - 1] ?? up.address }
    const t = now()
    sweep(t)
    if (id === null) {
      if (last) noteConnection(name, { host: hostOf(), port, sent, received })
      return
    }
    if (ended.get(name)?.has(id)) return
    const conns = open.get(name)
    const c = conns?.get(id)
    if (conns && c) {
      const more = { sent: Math.max(0, sent - c.sent), received: Math.max(0, received - c.received) }
      c.sent = Math.max(c.sent, sent)
      c.received = Math.max(c.received, received)
      c.at = t
      conns.delete(id)
      if (last) { count--; end(name, id, t); if (!conns.size) open.delete(name) } else conns.set(id, c)
      noteConnection(name, { host: c.host, port: c.port, ...more, opened: false })
      return
    }
    const host = hostOf()
    if (last) { end(name, id, t); noteConnection(name, { host, port, sent, received }); return }
    // Too many followed: counted when it ends
    if (count >= l.openConnections || (conns?.size ?? 0) >= l.openPerSandbox) return
    const m = conns ?? new Map<string, Open>()
    open.set(name, m)
    m.set(id, { host, port, sent, received, at: t })
    count++
    noteConnection(name, { host, port, sent, received })
  }
  return { logged, open: () => count }
}

/** How many questions, whole or begun, a TCP buffer holds; Infinity when one says it is longer than a question may be */
function waiting(buf: Buffer): number {
  let n = 0
  for (let at = 0; at < buf.length; n++) {
    if (at + 1 >= buf.length) return n + 1
    const len = buf.readUInt16BE(at)
    if (len > MAX_QUERY) return Infinity
    at += 2 + len
  }
  return n
}

function listen(server: net.Server, address: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, address, () => { server.off('error', reject); resolve((server.address() as net.AddressInfo).port) })
  })
}

function bindGrpc(server: grpc.Server, address: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => server.bindAsync(`${address}:${port}`, grpc.ServerCredentials.createInsecure(), (err, p) => err ? reject(err) : resolve(p)))
}

/** Every listener, on this address only. Ports 0 (tests): any free one, as returned. */
export async function serveEgress(address: string, ports: EgressPorts = PORTS, deps: EgressDeps = {}): Promise<EgressServers> {
  const l: EgressLimits = { ...LIMITS, ...deps.limits }
  const lookup = lookups(deps.lookup ?? defaultLookup, l)
  const resolveDns = deps.resolve
  const closers: Array<() => Promise<void>> = []
  const close = async () => { for (const c of closers.reverse()) await c().catch(() => {}) }
  try {
    const authz = new grpc.Server({ 'grpc.max_receive_message_length': 64 * 1024 })
    authz.addService(load('authz.proto').envoy.service.auth.v3.Authorization.service, {
      Check: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        check(call.getPeer(), call.request, lookup)
          .then(ok => cb(null, ok ? ALLOW : DENY))
          .catch(err => { console.error(`[egress] a check failed (${err instanceof Error ? err.message : err}): refused`); cb(null, DENY) })
      },
    })
    const authzPort = await bindGrpc(authz, address, ports.authz)
    closers.push(() => new Promise(r => authz.tryShutdown(() => r())))

    const { logged } = connectionLog(l)
    const log = new grpc.Server({ 'grpc.max_receive_message_length': 1024 * 1024 })
    log.addService(load('als.proto').envoy.service.accesslog.v3.AccessLogService.service, {
      StreamAccessLogs: (call: grpc.ServerReadableStream<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        const ip = peerIp(call.getPeer())
        call.on('error', () => {})
        if (!ip || !sandboxAt(ip)) { cb({ code: grpc.status.PERMISSION_DENIED, details: 'not a gateway' }); return }
        call.on('data', (msg: unknown) => {
          try {
            // Asked again for every message: the address may have changed hands since the stream opened
            const name = sandboxAt(ip)
            const entries = (msg as any)?.tcp_logs?.log_entry
            if (!name || !Array.isArray(entries)) return
            for (const e of entries.slice(0, MAX_LOG_ENTRIES)) logged(name, e)
          } catch (err) {
            console.error(`[egress] a connection log entry failed (${err instanceof Error ? err.message : err})`)
          }
        })
        call.on('end', () => cb(null, {}))
      },
    })
    const logPort = await bindGrpc(log, address, ports.log)
    closers.push(() => new Promise(r => log.tryShutdown(() => r())))

    let inFlight = 0
    const dnsPeers = perKey(l.dnsPerPeer)
    const dnsAnswer = async (peer: string, name: string, q: Buffer): Promise<Buffer> => {
      if (inFlight >= l.dnsInFlight || !dnsPeers.take(peer)) return refused(q)
      inFlight++
      try { return await answer(name, q, resolveDns) } finally { inFlight--; dnsPeers.give(peer) }
    }

    const udpSocket = () => {
      const udp = dgram.createSocket('udp4')
      udp.on('error', err => console.error(`[egress] DNS (UDP): ${err.message}`))
      udp.on('message', (msg, from) => {
        if (msg.length > MAX_QUERY) return
        const name = sandboxAt(from.address)
        if (!name) return
        void dnsAnswer(from.address, name, msg).then(b => {
          if (b.length) udp.send(b.length > udpLimit(msg) ? truncated(msg) : b, from.port, from.address)
        }).catch(() => {})
      })
      return udp
    }
    const bindUdp = (udp: dgram.Socket, port: number) => new Promise<void>((resolve, reject) => {
      udp.once('error', reject)
      udp.bind({ address, port }, () => { udp.off('error', reject); resolve() })
    })

    const tcpPeers = perKey(l.tcpPerPeer)
    const tcp = net.createServer(sock => {
      const from = sock.remoteAddress ?? ''
      sock.on('error', () => {})
      if (!sandboxAt(from) || !tcpPeers.take(from)) { sock.destroy(); return }
      // Idle, or open too long however busy
      const life = setTimeout(() => sock.destroy(), l.tcpLifetimeMs)
      sock.once('close', () => { tcpPeers.give(from); clearTimeout(life) })
      sock.setTimeout(l.tcpIdleMs, () => sock.destroy())
      let buf = EMPTY
      let busy = false
      const drained = () => new Promise<void>(resolve => {
        const done = () => { sock.off('drain', done); sock.off('close', done); resolve() }
        sock.on('drain', done)
        sock.on('close', done)
      })
      const pump = async () => {
        if (busy) return
        busy = true
        try {
          while (buf.length >= 2 && !sock.destroyed) {
            const len = buf.readUInt16BE(0)
            if (len > MAX_QUERY) { sock.destroy(); return }
            if (buf.length < 2 + len) return
            const q = buf.subarray(2, 2 + len)
            buf = buf.subarray(2 + len)
            const name = sandboxAt(from)
            const b = name ? await dnsAnswer(from, name, q) : EMPTY
            if (!b.length || sock.destroyed) { sock.destroy(); return }
            const head = Buffer.alloc(2)
            head.writeUInt16BE(b.length)
            // A client that does not read its answers is not answered without end
            if (!sock.write(Buffer.concat([head, b]))) {
              if (sock.writableLength > l.tcpUnread) { sock.destroy(); return }
              await drained()
            }
          }
        } catch { sock.destroy() } finally { busy = false }
      }
      sock.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d])
        void pump()
        // A few questions may wait for the one being answered; more, or one longer than a question, is no DNS client
        if (waiting(buf) > l.tcpWaiting) sock.destroy()
      })
    })
    tcp.maxConnections = l.tcpConnections
    // UDP on the same port as TCP: 53, or with port 0 (tests) the one TCP got, tried again when UDP may not have it
    let udpPort = 0
    for (let attempt = 0; ; attempt++) {
      udpPort = await listen(tcp, address, ports.dns)
      const udp = udpSocket()
      try {
        await bindUdp(udp, udpPort)
        closers.push(() => new Promise(r => udp.close(() => r())))
        break
      } catch (err) {
        try { udp.close() } catch { /* never bound */ }
        await new Promise<void>(r => tcp.close(() => r()))
        if (ports.dns !== 0 || attempt >= 10) throw err
      }
    }
    closers.push(() => new Promise(r => tcp.close(() => r())))

    const inside = insideServer({ connections: l.insideConnections, perPeer: l.insidePerPeer })
    const insidePort = await listen(inside, address, ports.inside)
    closers.push(() => new Promise(r => { inside.closeAllConnections(); inside.close(() => r()) }))

    return { ports: { authz: authzPort, log: logPort, inside: insidePort, dns: udpPort }, close }
  } catch (err) {
    await close()
    throw err
  }
}

/** How the start asks Docker: each question at most timeoutMs; the self-inspect tries times, pauseMs apart. */
export interface StartAsking { timeoutMs: number; tries: number; pauseMs: number }
const ASKING: StartAsking = { timeoutMs: 5000, tries: 4, pauseMs: 2000 }

/** p, or an error after ms: a Docker that hangs holds nothing up for longer (the migrations wait for the start). */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms) })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** Docker's "no such container": Purgatorium is not a container this Docker knows (not run in Docker). */
const noSuchContainer = (err: unknown) => (err as { statusCode?: unknown } | null)?.statusCode === 404

/**
 * Purgatorium's address on egress-net (as internalListenAddress finds its own): a string, null when Docker says it is
 * not there, 'no-container' when Docker does not know this container, 'unknown' when Docker gave no answer after every
 * try.
 */
async function egressAddress(inspect: SelfInspect | undefined, ask: StartAsking): Promise<string | null | 'no-container' | 'unknown'> {
  const self = inspect ?? (async () => {
    return (await import('../hostInfo')).inspectWeb()
  })
  for (let attempt = 1; ; attempt++) {
    try {
      const me = await within(self(), ask.timeoutMs)
      return me.NetworkSettings?.Networks?.[EGRESS_NETWORK]?.IPAddress || null
    } catch (err) {
      if (noSuchContainer(err)) return 'no-container'
      const why = err instanceof Error ? err.message : String(err)
      if (attempt >= ask.tries) {
        console.error(`[egress] Docker did not answer about Purgatorium's own container (${why}), ${attempt} tries`)
        return 'unknown'
      }
      await new Promise(r => setTimeout(r, ask.pauseMs))
    }
  }
}

/**
 * Listens on Purgatorium's address on egress-net, the one EGRESS_NET gives it. Off for this run (egressStatus): a bad
 * EGRESS_NET, EGRESS_FIREWALL=off, an old engine, or Docker saying Purgatorium is not there (an old
 * docker-compose.yml, not in Docker): nothing listens, no sandbox gets a gateway. Docker not answering is no such
 * answer: the status stays pending (nothing listens, no sandbox is made, none is moved), never off.
 */
export async function startEgressServer(opts: { inspect?: SelfInspect; serve?: (address: string) => Promise<EgressServers>; apiVersion?: () => Promise<string>; asking?: Partial<StartAsking> } = {}): Promise<void> {
  egressStartBegins()
  let end: Parameters<typeof egressStartEnds>[0] = 'off'
  // For an off the start found: what an admin does about it (egressOffWhy; EGRESS_FIREWALL and EGRESS_NET it reads itself)
  let why: string | undefined
  try {
    if (!firewallOn()) { console.log('[egress] EGRESS_FIREWALL=off: no sandbox gets an egress gateway'); return }
    // configWarnings says why
    const n = egressNet()
    if (n.warnings.length) return
    const ask = { ...ASKING, ...opts.asking }
    // Docker Engine older than 25.0: no gateway can be made (compose connects its second network after create, which
    // the filter refuses), and the migration would take every sandbox down for nothing. Off for this run: nothing is
    // moved, made or taken down. An engine that cannot be asked is not taken for an old one: off would leave new
    // sandboxes open
    const version = await within((opts.apiVersion ?? (async () => (await (await import('../hostInfo')).hostInfo(systemCaller('egress'), ['apiVersion'])).apiVersion))(), ask.timeoutMs).catch(() => '')
    const old = egressEngineWarning(version)
    if (old) { console.warn(`[egress] ${old}`); why = offBecause.oldEngine(old); return }
    const address = await egressAddress(opts.inspect, ask)
    if (address === 'unknown') {
      end = 'pending'
      console.error(`[egress] the egress firewall is not ready: nothing answers the gateways (they let nothing out), no sandbox is made and none is moved until Purgatorium is restarted with Docker answering`)
      return
    }
    if (address !== n.purgatorium) {
      why = address === 'no-container' ? offBecause.notAContainer() : address ? offBecause.wrongAddress(address, n.purgatorium) : offBecause.notOnEgressNet()
      console.warn(`[egress] WARNING: ${address === 'no-container' ? `not a container Docker knows, so not on the ${EGRESS_NETWORK} network` : address ? `on ${EGRESS_NETWORK} at ${address}, not ${n.purgatorium} (EGRESS_NET)` : `not on the ${EGRESS_NETWORK} network`}: no sandbox gets an egress gateway, nothing the sandboxes send out is filtered. Use the docker-compose.yml of this release.`)
      return
    }
    end = { address }
    const host = hostAddressesWarning(process.env)
    if (host) console.warn(`[egress] ${host}`)
    try {
      await (opts.serve ?? (a => serveEgress(a)))(address)
      console.log(`[egress] answering the gateways on ${address}`)
    } catch (err) {
      // Active all the same: the gateways get no answer, so nothing new gets out
      console.error(`[egress] could not listen on ${address} (${err instanceof Error ? err.message : err}): no sandbox can open a connection`)
    }
  } catch (err) {
    // Whatever else failed: not known to be off
    end = 'pending'
    throw err
  } finally {
    egressStartEnds(end, why)
    try { await announceToExecutor() } catch (err) {
      console.error(`[egress] the executor could not be told of the firewall (${err instanceof Error ? err.message : err}): asked again every ${ANNOUNCE_RETRY_MS / 1000} s; meanwhile no sandbox is made and none is moved`)
      announceAgain()
    }
  }
}

/**
 * Tells the executor the ranges, then the firewall's status (what is made once it is active goes by them): once the
 * firewall's start has ended, and again for each new start of the executor (drain.ts sees it), whose readiness
 * waits for it. Each may come twice: both are the same again.
 */
export async function announceToExecutor(): Promise<void> {
  await executor().call(systemCaller('egress'), 'egress.setRanges', serverRanges())
  await executor().call(systemCaller('egress'), 'egress.ready', { status: egressStatus() })
}

export const ANNOUNCE_RETRY_MS = 5000
let retrying: ReturnType<typeof setTimeout> | null = null
function announceAgain(): void {
  if (retrying) return
  retrying = setTimeout(() => {
    retrying = null
    announceToExecutor().then(() => console.log('[egress] the executor was told of the firewall'), () => announceAgain())
  }, ANNOUNCE_RETRY_MS)
  retrying.unref?.()
}
