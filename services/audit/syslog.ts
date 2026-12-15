import os from 'node:os'
import net from 'node:net'
import tls from 'node:tls'
import dgram from 'node:dgram'
import type { AuditEvent } from './event'

export interface SyslogTarget { proto: 'udp' | 'tcp' | 'tls'; host: string; port: number }

const URL_FORM = /^(udp|tcp|tls):\/\/(\[[0-9a-f:.]+\]|[^\s:/[\]@]+):(\d{1,5})\/?$/i

/** AUDIT_SYSLOG: null when empty (off), an error when it does not parse. */
export function parseSyslogUrl(raw: string | undefined): SyslogTarget | null | { error: string } {
  const value = (raw ?? '').trim()
  if (!value) return null
  const m = URL_FORM.exec(value)
  if (!m) return { error: 'not udp://, tcp:// or tls:// with a host and a port' }
  const port = Number(m[3])
  if (port < 1 || port > 65_535) return { error: 'the port is not 1-65535' }
  const host = m[2].startsWith('[') ? m[2].slice(1, -1) : m[2]
  return { proto: m[1].toLowerCase() as SyslogTarget['proto'], host, port }
}

/** RFC 5424, facility 13 (log audit), severity 6: the message is the event's JSON, as in the file. */
export function syslogLine(e: AuditEvent, hostname: string): string {
  const host = hostname.replace(/[^!-~]/g, '-').slice(0, 255) || '-'
  return `<110>1 ${e.at} ${host} p9m - audit - ${JSON.stringify(e)}`
}

export interface Forwarder {
  send(e: AuditEvent): void
  stats(): { queued: number; sent: number; dropped: number }
  close(): void
}
export interface ForwarderOptions {
  queueMax?: number                                            // default 10 000; the oldest is dropped when full
  retryMs?: number                                             // default 5 000, doubling up to 60 000
  onGap?: (from_seq: number, to_seq: number) => void           // the range dropped, once the collector takes events again
  connect?: (t: SyslogTarget) => net.Socket                    // TCP and TLS only (tests)
  log?: (line: string) => void                                 // default console.error
  hostname?: string
}

const MAX_RETRY_MS = 60_000
const CONNECT_TIMEOUT_MS = 10_000

// A FIFO with O(1) shift: 25 000 sends into a full queue must not move 10 000 entries each.
class Fifo<T> {
  private items: T[] = []
  private head = 0
  get length(): number { return this.items.length - this.head }
  push(x: T): void { this.items.push(x) }
  peek(): T | undefined { return this.items[this.head] }
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined
    const x = this.items[this.head]
    this.items[this.head++] = undefined as T
    if (this.head > 1024 && this.head * 2 > this.items.length) { this.items = this.items.slice(this.head); this.head = 0 }
    return x
  }
  unshiftAll(xs: T[]): void { this.items = xs.concat(this.items.slice(this.head)); this.head = 0 }
  clear(): void { this.items = []; this.head = 0 }
}

/**
 * Sends audit events to a syslog collector. send() only queues; a bounded queue drops its oldest entry when full
 * and reports the dropped range through onGap once the collector takes events again. Nothing here holds the
 * process open, and no socket error is ever left unhandled.
 */
export function createForwarder(target: SyslogTarget, o: ForwarderOptions = {}): Forwarder {
  const queueMax = Math.max(1, o.queueMax ?? 10_000)
  const retryMs = Math.max(1, o.retryMs ?? 5_000)
  const log = o.log ?? ((line: string) => console.error(line))
  const hostname = o.hostname ?? safeHostname()
  const where = `${target.proto}://${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`

  const queue = new Fifo<AuditEvent>()
  let inflight: AuditEvent[] = []                              // TCP: handed to the socket, not yet flushed
  let sent = 0, dropped = 0
  let gap: { from: number; to: number } | null = null
  let closed = false
  let up = false                                               // connected (TCP/TLS), or the last datagram went out (UDP)
  let failing = false                                          // a failure was logged; the next success says so
  let backoff = retryMs
  let generation = 0                                           // callbacks of an old connection are ignored
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let pumpQueued = false
  let stream: net.Socket | null = null
  let waitingDrain = false
  let udp: dgram.Socket | null = null
  let udpBusy = false
  let udpReady = false                                         // connect() done: send() may be called

  function safeLog(line: string): void {
    try { log(line) } catch { /* never mind */ }
  }

  function drop(e: AuditEvent): void {
    dropped++
    if (!gap) gap = { from: e.seq, to: e.seq }
    else { gap.from = Math.min(gap.from, e.seq); gap.to = Math.max(gap.to, e.seq) }
  }

  // Reported only when the collector takes events and the queue is at most half full, so the gap event itself
  // finds room: it cannot drop an entry and cause the next gap.
  function maybeGap(): void {
    if (!gap || !up || closed || queue.length > queueMax / 2) return
    const { from, to } = gap
    gap = null
    try { o.onGap?.(from, to) } catch { /* the caller's problem */ }
  }

  function trim(): void {
    while (queue.length > queueMax) drop(queue.shift()!)
  }

  function schedulePump(): void {
    if (pumpQueued || closed) return
    pumpQueued = true
    setImmediate(() => { pumpQueued = false; pump() })
  }

  function failed(err: unknown, gen: number): void {
    if (gen !== generation || closed) return
    generation++
    up = false
    if (!failing) { failing = true; safeLog(`[audit] syslog ${where}: ${err instanceof Error ? err.message : String(err)} (retrying, the file keeps every event)`) }
    if (stream) { const s = stream; stream = null; try { s.destroy() } catch { /* gone */ } }
    if (udp) { const s = udp; udp = null; try { s.close() } catch { /* gone */ } }
    if (inflight.length) { queue.unshiftAll(inflight); inflight = []; trim() }
    waitingDrain = false
    udpBusy = false
    udpReady = false
    const wait = backoff
    backoff = Math.min(backoff * 2, MAX_RETRY_MS)
    retryTimer = setTimeout(open, wait)
    retryTimer.unref()
  }

  function connected(gen: number): void {
    if (gen !== generation || closed) return
    up = true
    backoff = retryMs
    if (failing) { failing = false; safeLog(`[audit] syslog ${where}: connected`) }
    schedulePump()
  }

  function open(): void {
    retryTimer = null
    if (closed) return
    const gen = ++generation
    if (target.proto === 'udp') return openUdp(gen)
    let s: net.Socket
    try {
      s = o.connect ? o.connect(target)
        : target.proto === 'tls' ? tls.connect({ host: target.host, port: target.port, ...(net.isIP(target.host) ? {} : { servername: target.host }) })
        : net.connect({ host: target.host, port: target.port })
    } catch (err) { failed(err, gen); return }
    stream = s
    let lastError: unknown = null
    s.on('error', err => { lastError = err })                  // 'close' follows
    s.on('close', () => failed(lastError ?? new Error('connection closed'), gen))
    s.on('drain', () => { if (gen === generation) { waitingDrain = false; schedulePump() } })
    s.on('data', () => { /* a collector says nothing we need */ })
    s.setTimeout(CONNECT_TIMEOUT_MS, () => { lastError = new Error('connect timed out'); s.destroy() })
    s.once(target.proto === 'tls' ? 'secureConnect' : 'connect', () => {
      s.setTimeout(0)
      s.setKeepAlive(true, 30_000)
      connected(gen)
    })
    s.unref()
  }

  function openUdp(gen: number): void {
    let s: dgram.Socket
    try {
      s = dgram.createSocket(net.isIPv6(target.host) ? 'udp6' : 'udp4')
      udp = s
      s.on('error', err => failed(err, gen))
      s.unref()
      s.connect(target.port, target.host, (err?: Error) => {
        if (err) { failed(err, gen); return }
        if (gen === generation) { udpReady = true; schedulePump() }
      })
    } catch (err) { failed(err, gen) }
  }

  function pump(): void {
    if (closed) return
    if (target.proto === 'udp') return pumpUdp()
    const s = stream
    if (!s || !up) return
    const gen = generation
    while (!waitingDrain && queue.length) {
      const e = queue.shift()!
      const line = Buffer.from(syslogLine(e, hostname), 'utf8')
      inflight.push(e)
      // RFC 6587 octet counting: the length is in bytes
      const ok = s.write(Buffer.concat([Buffer.from(`${line.length} `, 'ascii'), line]), err => {
        if (err || gen !== generation) return                  // re-sent whole on the next connection
        const i = inflight.indexOf(e)
        if (i >= 0) { inflight.splice(i, 1); sent++ }
      })
      if (!ok) waitingDrain = true
    }
    maybeGap()
  }

  function pumpUdp(): void {
    const s = udp
    if (!s || !udpReady || udpBusy) return
    const e = queue.peek()
    if (!e) return
    const gen = generation
    udpBusy = true
    let buf: Buffer
    try { buf = Buffer.from(syslogLine(e, hostname), 'utf8') } catch (err) { udpBusy = false; failed(err, gen); return }
    try {
      s.send(buf, err => {
        if (gen !== generation) return
        udpBusy = false
        if (err && (err as NodeJS.ErrnoException).code === 'EMSGSIZE') { if (queue.peek() === e) drop(queue.shift()!) }
        else if (err) { failed(err, gen); return }
        else {
          if (queue.peek() === e) queue.shift()
          sent++
          up = true
          backoff = retryMs
          if (failing) { failing = false; safeLog(`[audit] syslog ${where}: sending again`) }
          maybeGap()
        }
        schedulePump()
      })
    } catch (err) { failed(err, gen) }
  }

  open()

  return {
    send(e) {
      if (closed) return
      queue.push(e)
      trim()
      if (up || target.proto === 'udp') schedulePump()
    },
    stats: () => ({ queued: queue.length + inflight.length, sent, dropped }),
    close() {
      if (closed) return
      closed = true
      generation++
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
      if (stream) { try { stream.destroy() } catch { /* gone */ } stream = null }
      if (udp) { try { udp.close() } catch { /* gone */ } udp = null }
      queue.clear()
      inflight = []
    },
  }
}

function safeHostname(): string {
  try { return os.hostname() } catch { return '-' }
}
