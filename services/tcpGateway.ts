import { X509Certificate } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import { Duplex } from 'node:stream'
import { readSni } from './sni'

export interface Target { host: string; port: number }
/** Where TLS goes on, with keys that this connection alone uses */
export interface TlsTarget extends Target { tls: { servername: string; ca: string; cert: string; key: string } }
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])

/** The open connections of a certificate are asked about this often, and end after this long without a yes: within ten seconds of its end */
const ASK_MS = 3_000
const SURE_MS = 8_500

/**
 * The certificate this connection showed, in base64, when the CA signed it and its dates are right; else null. Node does
 * not judge it here (only tls.Server does), and nothing it says of a connection is taken for that.
 */
function shownOf(secure: tls.TLSSocket, ca: string, now = Date.now()): string | null {
  try {
    const c = secure.getPeerX509Certificate()
    if (!c || !c.verify(new X509Certificate(ca).publicKey)) return null
    return Date.parse(c.validFrom) <= now && now < Date.parse(c.validTo) ? c.raw.toString('base64') : null
  } catch { return null }
}

const addressOf = (sock: net.Socket): string | null => sock.remoteAddress?.replace(/^::ffff:/, '') || null

/** What a connection starts with: a TLS handshake, a Postgres SSLRequest, or something else. */
export function classifyFirstBytes(buf: Buffer): 'tls' | 'postgres' | 'other' | 'more' {
  if (buf.length === 0) return 'more'
  if (buf[0] === 0x16) return 'tls'
  const n = Math.min(buf.length, SSL_REQUEST.length)
  if (buf.subarray(0, n).equals(SSL_REQUEST.subarray(0, n))) return buf.length >= SSL_REQUEST.length ? 'postgres' : 'more'
  return 'other'
}

/**
 * TLS-only TCP entry for sandbox ports (Traefik passes `*-tcp.<domain>` through to it), in p9m-gateway (gateway/main.ts).
 * A Postgres client first sends an SSLRequest: answer S, then TLS. The SNI name picks
 * the target; the plaintext side goes to the sandbox's frps over traefik-net (under the sandbox's name), through its tunnel.
 *
 * Anyone can reach it through Traefik, so:
 * one deadline covers everything up to a finished TLS handshake, at most `maxPending`
 * connections may wait for a target at once, and `resolve` is told when the client leaves.
 *
 * While there is a `ca`, nobody gets further than the handshake without a certificate of it that `counts`: nothing is
 * looked up or woken before, no name is passed through, and what came in without one before that ends.
 */
export function startTcpGateway(opts: {
  port: number; host?: string; key: string | Buffer; cert: string | Buffer
  /** ip: the connection's address as the socket says it (behind Traefik: Traefik's), null when it has none. certificate: what it showed, null when none was demanded */
  resolve: (sni: string, signal: AbortSignal, ip: string | null, certificate: string | null) => Promise<Target | null>
  /** The CA whose certificate every connection has to show (PEM); null: none has to */
  ca?: () => string | null
  /** Whether such a certificate (base64 of its DER) counts now: not revoked. No answer is no */
  counts?: (certificate: string) => Promise<boolean>
  /** No connection at all while it says so: those that are open end within a second */
  closed?: () => boolean
  firstBytesTimeoutMs?: number; maxPending?: number; log?: (line: string) => void
  /** While a connection whose TLS ends here is open; as passthrough's. */
  keepAlive?: (sni: string, lastTraffic: () => number) => () => void
  /** Names whose TLS is not ours to terminate (a sandbox's dockerd): the stream goes through as it came. */
  passthrough?: {
    match: (sni: string) => boolean
    resolve: (sni: string, signal: AbortSignal) => Promise<Target | null>
    /** While the connection is open (e.g. renewing the sandbox's sleep timer); `lastTraffic` is when bytes last
     * went through, either way (ms since the epoch). Returns its stop. */
    keepAlive?: (sni: string, lastTraffic: () => number) => () => void
  }
  /** Names that open only with a certificate of this CA that `counts`, whether or not the others ask for one (a sandbox's
   * dockerd, with its TLS ended here and begun again); no CA: they are closed */
  engine?: {
    match: (sni: string) => boolean
    ca: () => string | null
    resolve: (sni: string, signal: AbortSignal, certificate: string) => Promise<TlsTarget | null>
    /** As passthrough's */
    keepAlive?: (sni: string, lastTraffic: () => number) => () => void
  }
}): Promise<net.Server> {
  const log = opts.log ?? (line => console.log(`[tcp] ${line}`))
  // A client that reconnects in a loop (Docker Desktop to a sleeping sandbox's context) logs once in a while
  const noTargetLogged = new Map<string, number>()
  const logNoTarget = (sni: string, why = 'no such address') => {
    const key = `${sni} ${why}`
    if (Date.now() - (noTargetLogged.get(key) ?? 0) < 10 * 60_000) return
    // Strangers make up names: no more than this many are kept
    if (noTargetLogged.size >= 1000) noTargetLogged.clear()
    noTargetLogged.set(key, Date.now())
    log(`${sni}: ${why}`)
  }
  const noTls = new Set<string>() // the causes logged
  const ca = () => opts.ca?.() ?? null
  const counts = async (certificate: string) => await opts.counts?.(certificate) === true
  /** Why what a connection showed opens nothing; null: it counts */
  const whyNot = async (certificate: string | null) => !certificate ? 'no certificate of this server' : await counts(certificate) ? null : 'its certificate does not count'
  const maxPending = opts.maxPending ?? 256
  let pending = 0

  /** Whether each had to show a certificate; null: not that far yet */
  const open = new Map<net.Socket, boolean | null>()
  const server = net.createServer(client => {
    client.on('error', () => {})
    if (opts.closed?.()) { client.destroy(); return }
    open.set(client, null)
    client.on('close', () => open.delete(client))
    let buf = Buffer.alloc(0)
    // Until the TLS handshake is done: a client that sends nothing, part of a message, or stalls
    // after the SSLRequest is closed here, so it cannot hold a socket for ever.
    const timer = setTimeout(() => client.destroy(), opts.firstBytesTimeoutMs ?? 10_000)
    client.on('close', () => clearTimeout(timer))
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const kind = classifyFirstBytes(buf)
      if (kind === 'more') return
      let engine = false
      if (kind === 'tls' && (opts.passthrough || opts.engine)) {
        const sni = readSni(buf)
        if (sni === 'more') return // the rest of the ClientHello is on its way (the first-bytes timer still runs)
        engine = !!sni && opts.engine?.match(sni) === true
        if (sni && opts.passthrough?.match(sni)) {
          client.off('data', onData)
          // Whose TLS is not ours cannot be asked for a certificate
          if (ca()) { logNoTarget(sni, 'closed while everybody has to show a certificate'); client.destroy(); return }
          open.set(client, false)
          void passThrough(client, buf, sni, timer)
          return
        }
      }
      client.off('data', onData)
      if (kind === 'other') { client.destroy(); return }
      if (kind === 'postgres') {
        client.write('S')
        terminate(client, buf.subarray(SSL_REQUEST.length), timer, false)
      } else {
        terminate(client, buf, timer, engine)
      }
    }
    client.on('data', onData)
  })
  server.on('error', err => log(`server: ${err.message}`))
  const cut = setInterval(() => {
    if (!open.size) return
    const all = opts.closed?.(), demanded = ca() !== null
    for (const [c, showed] of open) if (all || (demanded && showed === false)) c.destroy()
    // Looked at here, every second: at the slower questions below it would come up to three seconds late
    for (const e of shown.values()) if ((demanded || e.always) && Date.now() - e.sure > SURE_MS) end(e.by, 'nobody said that their certificate still counts')
  }, 1_000).unref()

  /** The certificates of the open connections: who they are, and when each was last asked about and still counted.
   * always: those of `engine`, which need theirs in every mode; apart from the others with the same one */
  const shown = new Map<string, { certificate: string; always: boolean; sure: number; by: Set<tls.TLSSocket> }>()
  const hold = (certificate: string, always: boolean, sure: number, secure: tls.TLSSocket) => {
    const id = `${always} ${certificate}`, e = shown.get(id) ?? { certificate, always, sure, by: new Set() }
    shown.set(id, e)
    e.sure = Math.max(e.sure, sure)
    e.by.add(secure)
    secure.once('close', () => { e.by.delete(secure); if (!e.by.size && shown.get(id) === e) shown.delete(id) })
  }
  const end = (by: Set<tls.TLSSocket>, why: string) => { log(`${by.size} open connection${by.size === 1 ? '' : 's'} ended: ${why}`); for (const s of by) s.destroy() }
  const ask = setInterval(() => {
    const demanded = ca() !== null, now = Date.now()
    for (const e of shown.values()) {
      // Nobody has to show one any more
      if (!demanded && !e.always) { e.sure = now; continue }
      counts(e.certificate).then(yes => { if (yes) e.sure = Math.max(e.sure, now); else if (e.by.size) end(e.by, 'their certificate does not count any more') }, () => { /* asked again */ })
    }
  }, ASK_MS).unref()
  server.on('close', () => { clearInterval(cut); clearInterval(ask) })

  /**
   * The socket as a stream that first yields the bytes already read while sniffing.
   * (A TLSSocket wrapped directly around the net.Socket would read it natively and
   * never see bytes handed back with unshift, so the handshake would never start.)
   *
   * What a stranger sends must end nobody's connection but theirs: Node throws out of the TLS, into this stream's data
   * event, when a certificate with a wrong signature comes together with the first bytes after the handshake.
   */
  function withPrefix(sock: net.Socket, prefix: Buffer): Duplex {
    const emit = Duplex.prototype.emit
    const d: Duplex = new Duplex({
      read() { sock.resume() },
      write(chunk, _enc, cb) { sock.write(chunk, cb) },
      final(cb) { sock.end(() => cb()) },
      destroy(err, cb) { sock.destroy(); cb(err) },
    })
    d.emit = function (this: Duplex, ...event: Parameters<typeof emit>) {
      try { return emit.apply(this, event) } catch (err) {
        logNoTarget('TLS', `a connection ended: ${err instanceof Error ? err.message : err}`)
        d.destroy()
        return false
      }
    } as typeof emit
    if (prefix.length) d.push(prefix)
    sock.on('data', chunk => { if (!d.push(chunk)) sock.pause() })
    sock.on('end', () => d.push(null))
    sock.on('close', () => d.destroy())
    return d
  }

  /**
   * The way to a sandbox's dockerd. The end of the input is said in TLS alone, as Docker's own command says it: the tunnel
   * to the sandbox (frp) closes both ways as soon as the TCP says that one has ended, and an answer after that is lost.
   */
  function throughTunnel(host: string, port: number): Duplex {
    const sock = net.connect(port, host)
    const d: Duplex = new Duplex({
      // Closed when the TLS over it is: before that, what nobody has read of the answer yet would go with it
      autoDestroy: false,
      read() { sock.resume() },
      write(chunk, _enc, cb) { sock.write(chunk, cb) },
      final(cb) { cb() },
      destroy(err, cb) { sock.destroy(); cb(err) },
    })
    sock.on('data', chunk => { if (!d.push(chunk)) sock.pause() })
    sock.on('end', () => d.push(null))
    sock.on('error', err => d.destroy(err))
    sock.on('close', () => { if (!sock.readableEnded) d.destroy() })
    return d
  }

  /** The TLS stream as it came, to the target the passthrough resolver picks: the gateway never holds its keys. */
  async function passThrough(client: net.Socket, first: Buffer, sni: string, timer: NodeJS.Timeout) {
    clearTimeout(timer)
    if (pending >= maxPending) { log(`${sni}: too many connections waiting, refused`); client.destroy(); return }
    client.pause()
    const gone = new AbortController()
    client.once('close', () => gone.abort())
    pending++
    let target: Target | null = null
    try { target = await opts.passthrough!.resolve(sni, gone.signal) } catch (err) { log(`${sni}: ${err instanceof Error ? err.message : err}`); client.destroy(); return }
    finally { pending-- }
    if (!target) { logNoTarget(sni); client.destroy(); return }
    if (client.destroyed) return
    const upstream = net.connect(target.port, target.host)
    let lastTraffic = Date.now()
    const touch = () => { lastTraffic = Date.now() }
    client.on('data', touch)
    upstream.on('data', touch)
    const stopKeepAlive = opts.passthrough!.keepAlive?.(sni, () => lastTraffic) ?? (() => {})
    upstream.on('error', err => { log(`${sni} → ${target!.host}:${target!.port}: ${err.message}`); client.destroy() })
    client.on('close', () => { stopKeepAlive(); upstream.destroy() })
    upstream.on('close', () => client.destroy())
    upstream.once('connect', () => {
      log(`${sni} → ${target!.host}:${target!.port} (passthrough)`)
      upstream.write(first)
      client.pipe(upstream).pipe(client)
      client.resume()
    })
  }

  function terminate(client: net.Socket, first: Buffer, handshakeTimer: NodeJS.Timeout, engine: boolean) {
    const own = engine ? opts.engine : undefined, demanded = own ? own.ca() : ca()
    if (own && !demanded) { logNoTarget('a sandbox\'s Docker by a certificate', 'closed, this server has no client certificates yet'); client.destroy(); return }
    const raw = withPrefix(client, first), ip = addressOf(client)
    open.set(client, demanded !== null)
    // Throws for a certificate it cannot use, in a data handler: it would end the process
    let secure: tls.TLSSocket
    try { secure = new tls.TLSSocket(raw, { isServer: true, key: opts.key, cert: opts.cert, ...(demanded && { requestCert: true, rejectUnauthorized: true, ca: demanded }) }) } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      if (!noTls.has(why)) { noTls.add(why); log(`TLS: no connection can be taken with this certificate: ${why}`) }
      raw.destroy()
      return
    }
    secure.on('error', (err: NodeJS.ErrnoException) => {
      // Everybody without a certificate ends here
      if (demanded && err.code === 'ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE') logNoTarget('TLS', 'no certificate shown'); else log(`TLS: ${err.message}`)
      secure.destroy()
    })
    secure.once('secure', async () => {
      clearTimeout(handshakeTimer)
      const sni = (secure as tls.TLSSocket & { servername?: string }).servername || ''
      if (pending >= maxPending) { log(`${sni}: too many connections waiting, refused`); secure.destroy(); return }
      secure.pause()
      const gone = new AbortController()
      secure.once('close', () => gone.abort())
      pending++
      let target: Target & Partial<TlsTarget> | null = null
      try {
        const certificate = demanded && shownOf(secure, demanded)
        if (demanded) {
          const asked = Date.now()
          const why = await whyNot(certificate)
          if (why) logNoTarget(sni, why)
          if (why || !certificate) { secure.destroy(); return }
          if (secure.destroyed) return
          hold(certificate, !!own, asked, secure)
        }
        target = own ? certificate ? await own.resolve(sni, gone.signal, certificate) : null : await opts.resolve(sni, gone.signal, ip, certificate)
      } catch (err) { log(`${sni}: ${err instanceof Error ? err.message : err}`); secure.destroy(); return }
      finally { pending-- }
      if (!target) { if (own) logNoTarget(sni); else log(`${sni || '(no SNI)'}: no such address`); secure.destroy(); return }
      if (secure.destroyed) return // the client left while we were resolving (waking)
      let upstream: net.Socket
      const tunnel = target.tls && throughTunnel(target.host, target.port)
      // Throws for keys it cannot use: they are read from the sandbox's folder
      try { upstream = tunnel ? tls.connect({ ...target.tls, socket: tunnel }) : net.connect(target.port, target.host) } catch (err) {
        log(`${sni}: ${err instanceof Error ? err.message : err}`); tunnel?.destroy(); secure.destroy(); return
      }
      upstream.on('error', err => { log(`${sni} → ${target!.host}:${target!.port}: ${err.message}`); secure.destroy() })
      secure.on('close', () => upstream.destroy())
      // Not at once: who reads slowly gets the end of the answer too
      for (const over of ['end', 'close']) upstream.on(over, () => secure.destroySoon())
      const keepAlive = own ? own.keepAlive : opts.keepAlive
      upstream.once(target.tls ? 'secureConnect' : 'connect', () => {
        log(`${sni} → ${target!.host}:${target!.port}`)
        if (keepAlive) {
          let lastTraffic = Date.now()
          const touch = () => { lastTraffic = Date.now() }
          secure.on('data', touch)
          upstream.on('data', touch)
          secure.on('close', keepAlive(sni, () => lastTraffic))
        }
        secure.pipe(upstream).pipe(secure)
        secure.resume()
      })
    })
  }

  return new Promise((resolve, reject) => {
    const onListenError = (err: Error) => reject(err)
    server.once('error', onListenError)
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => { server.off('error', onListenError); resolve(server) })
  })
}
