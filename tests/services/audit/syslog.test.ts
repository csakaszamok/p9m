import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import net from 'node:net'
import tls from 'node:tls'
import dgram from 'node:dgram'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { parseSyslogUrl, syslogLine, createForwarder } from '../../../services/audit/syslog'
import type { Forwarder } from '../../../services/audit/syslog'
import { createAuditWriter } from '../../../services/audit/writer'
import { recordEvent, auditTick, setAuditWriterForTests } from '../../../services/audit'
import { stopAuditForwarding } from '../../../services/audit/forward'
import { SYSTEM, ZERO_HASH } from '../../../services/audit/event'
import type { AuditEvent } from '../../../services/audit/event'
import { generateCertBundle } from '../../../services/tls'

const ev = (seq: number, detail: AuditEvent['detail'] = { n: seq }): AuditEvent => ({
  v: 1, seq, at: '2026-12-15T10:00:00.000Z', action: 'sandbox.create', outcome: 'ok', status: 200, channel: 'api',
  actor: { sub: 'alice' }, detail, prev: ZERO_HASH, hash: 'a'.repeat(64),
})

const closers: (() => void)[] = []
afterEach(() => { while (closers.length) try { closers.pop()!() } catch { /* already closed */ } })

const forwarder = (...a: Parameters<typeof createForwarder>): Forwarder => {
  const f = createForwarder(a[0], { log: () => {}, ...a[1] })
  closers.push(() => f.close())
  return f
}

/** A TCP (or TLS) collector that splits RFC 6587 octet-counted frames, counting BYTES. */
async function collector(o: { port?: number; tls?: tls.TlsOptions; paused?: boolean } = {}) {
  const frames: string[] = []
  let connections = 0
  const onSocket = (s: net.Socket) => {
    connections++
    let buf = Buffer.alloc(0)
    s.on('error', () => {})
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        const sp = buf.indexOf(0x20)
        if (sp < 0) return
        const len = Number(buf.subarray(0, sp).toString('ascii'))
        if (!Number.isInteger(len)) throw new Error('bad frame')
        if (buf.length < sp + 1 + len) return
        frames.push(buf.subarray(sp + 1, sp + 1 + len).toString('utf8'))
        buf = buf.subarray(sp + 1 + len)
      }
    })
    if (o.paused) s.pause()                                     // a collector that does not read
  }
  const server = o.tls ? tls.createServer(o.tls, onSocket) : net.createServer(onSocket)
  server.on('tlsClientError', () => {})
  await new Promise<void>(r => server.listen(o.port ?? 0, '127.0.0.1', () => r()))
  const sockets = new Set<net.Socket>()
  server.on(o.tls ? 'secureConnection' : 'connection', (s: net.Socket) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  const port = (server.address() as net.AddressInfo).port
  const close = () => { for (const s of sockets) s.destroy(); server.close() }
  closers.push(close)
  return { port, frames, connections: () => connections, close, sockets }
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()))
  const port = (s.address() as net.AddressInfo).port
  await new Promise(r => s.close(r))
  return port
}

const tail = (line: string) => JSON.parse(line.slice(line.indexOf(' - audit - ') + ' - audit - '.length))

describe('parseSyslogUrl', () => {
  it('reads the three forms', () => {
    expect(parseSyslogUrl('udp://logs.example.com:514')).toEqual({ proto: 'udp', host: 'logs.example.com', port: 514 })
    expect(parseSyslogUrl('tcp://10.0.0.5:601')).toEqual({ proto: 'tcp', host: '10.0.0.5', port: 601 })
    expect(parseSyslogUrl(' tls://logs:6514 ')).toEqual({ proto: 'tls', host: 'logs', port: 6514 })
    expect(parseSyslogUrl('tcp://[::1]:601')).toEqual({ proto: 'tcp', host: '::1', port: 601 })
  })
  it('is off when empty', () => {
    expect(parseSyslogUrl('')).toBeNull()
    expect(parseSyslogUrl(undefined)).toBeNull()
    expect(parseSyslogUrl('  ')).toBeNull()
  })
  it('refuses another scheme, a missing port or host, a bad port', () => {
    for (const bad of ['http://x:514', 'tcp://x', 'tcp://:601', 'udp://x:0', 'udp://x:70000', 'x:514', 'tcp://a b:1']) {
      expect(parseSyslogUrl(bad), bad).toHaveProperty('error')
    }
  })
})

describe('syslogLine', () => {
  it('is RFC 5424 with the event JSON as the message', () => {
    const line = syslogLine(ev(7), 'host')
    expect(line.startsWith('<110>1 2026-12-15T10:00:00.000Z host p9m - audit - {')).toBe(true)
    expect(tail(line)).toEqual(ev(7))
    expect(line).not.toContain('\n')
  })
  it('keeps the hostname one printable word', () => {
    expect(syslogLine(ev(1), 'a bé').split(' ')[2]).toBe('a-b-')
    expect(syslogLine(ev(1), '').split(' ')[2]).toBe('-')
  })
})

describe('createForwarder over TCP', () => {
  it('sends events framed by their length in octets, in order', async () => {
    const c = await collector()
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: c.port })
    const hostile = ev(3, { path: 'árvíztűrő tükörfúrógép 🙂', nl: 'a\nb' })
    f.send(ev(1)); f.send(ev(2)); f.send(hostile)
    await vi.waitFor(() => expect(c.frames).toHaveLength(3), { timeout: 10_000 })
    expect(c.frames.map(l => tail(l).seq)).toEqual([1, 2, 3])
    expect(tail(c.frames[2])).toEqual(hostile)
    expect(c.frames[2]).toBe(syslogLine(hostile, c.frames[2].split(' ')[2]))
    expect(f.stats()).toEqual({ queued: 0, sent: 3, dropped: 0 })
  })

  it('collector down: send never waits, the queue is bounded, one gap when it is back', async () => {
    const port = await freePort()
    const onGap = vi.fn()
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port }, { retryMs: 50, onGap })
    const t0 = performance.now()
    for (let i = 1; i <= 25_000; i++) f.send(ev(i))
    expect(performance.now() - t0).toBeLessThan(200)
    expect(f.stats()).toEqual({ queued: 10_000, sent: 0, dropped: 15_000 })
    const c = await collector({ port })
    await vi.waitFor(() => expect(c.frames).toHaveLength(10_000), { timeout: 20_000, interval: 50 })
    const seqs = c.frames.map(l => tail(l).seq)
    expect(seqs[0]).toBe(15_001)
    expect(seqs[9_999]).toBe(25_000)
    expect(seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1)).toBe(true)
    expect(onGap).toHaveBeenCalledTimes(1)
    expect(onGap).toHaveBeenCalledWith(1, 15_000, false)
    expect(f.stats()).toEqual({ queued: 0, sent: 10_000, dropped: 15_000 })
  }, 30_000)

  it('the gap event sent from onGap does not cause another gap', async () => {
    const port = await freePort()
    let next = 101
    const gaps: [number, number][] = []
    const f: Forwarder = forwarder({ proto: 'tcp', host: '127.0.0.1', port }, {
      retryMs: 50, queueMax: 10,
      onGap: (a, b) => { gaps.push([a, b]); f.send(ev(next++, { from_seq: a, to_seq: b })) },
    })
    for (let i = 1; i <= 100; i++) f.send(ev(i))
    const c = await collector({ port })
    await vi.waitFor(() => expect(c.frames).toHaveLength(11), { timeout: 20_000 })
    await new Promise(r => setTimeout(r, 200))
    expect(gaps).toEqual([[1, 90]])
    expect(c.frames.map(l => tail(l).seq)).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101])
  }, 30_000)

  it('reconnects after the collector drops the connection, and sends whole frames on the new one', async () => {
    const c = await collector()
    const log = vi.fn()
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: c.port }, { retryMs: 20, log })
    f.send(ev(1))
    await vi.waitFor(() => expect(c.frames).toHaveLength(1), { timeout: 10_000 })
    c.close()
    await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: 10_000 })
    const c2 = await collector({ port: c.port })
    for (let i = 2; i <= 50; i++) f.send(ev(i, { pad: 'x'.repeat(400) }))
    await vi.waitFor(() => expect(c2.frames.map(l => tail(l).seq)).toContain(50), { timeout: 20_000 })
    // Duplicates are allowed, torn frames are not: every frame parses
    const seqs = new Set([...c.frames, ...c2.frames].map(l => tail(l).seq))
    expect(seqs.size).toBe(50)
    expect(c2.connections()).toBeGreaterThanOrEqual(1)
  }, 30_000)

  // The collector is connected but reads slower than events come: drops and sends interleave while the queue is full
  async function slowCollector() {
    const gaps: [number, number, boolean][] = []
    const c = await collector({ paused: true })
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: c.port }, { queueMax: 100, onGap: (a, b, p) => gaps.push([a, b, p]) })
    await vi.waitFor(() => expect(c.sockets.size).toBe(1), { timeout: 10_000 })
    const trickle = setInterval(() => { for (const s of c.sockets) { s.resume(); setTimeout(() => s.pause(), 1) } }, 10)
    let seq = 0
    const until = Date.now() + 1_500
    while (Date.now() < until) {
      for (let i = 0; i < 50; i++) f.send(ev(++seq, { pad: 'x'.repeat(8_000) }))
      await new Promise(r => setTimeout(r, 5))
    }
    clearInterval(trickle)
    setTimeout(() => { for (const s of c.sockets) s.resume() }, 5)
    const received = () => new Set(c.frames.map(l => tail(l).seq))
    const dropped = () => gaps.reduce((n, [a, b]) => n + b - a + 1, 0)
    await vi.waitFor(() => expect(received().size + dropped()).toBeGreaterThanOrEqual(seq), { timeout: 20_000, interval: 50 })
    return { gaps, received: received(), seq, stats: f.stats() }
  }

  it('a slow collector: each gap names only seq that were not sent', async () => {
    const { gaps, received, seq, stats } = await slowCollector()
    expect(gaps.every(([, , partial]) => !partial)).toBe(true)
    for (const [a, b] of gaps) for (let n = a; n <= b; n++) expect(received.has(n), `seq ${n} in gap ${a}-${b}`).toBe(false)
    for (let n = 1; n <= seq; n++) expect(received.has(n) || gaps.some(([a, b]) => n >= a && n <= b), `seq ${n}`).toBe(true)
    expect(stats.dropped).toBe(gaps.reduce((n, [a, b]) => n + b - a + 1, 0))
  }, 40_000)

  // The same, step by step: a socket whose flushing the test decides
  class FakeSocket extends EventEmitter {
    full = true
    written: number[] = []
    private cbs: ((err?: Error | null) => void)[] = []
    write(b: Buffer, cb: (err?: Error | null) => void): boolean { this.written.push(tail(b.toString('utf8')).seq); this.cbs.push(cb); return !this.full }
    flush(): void { for (const cb of this.cbs.splice(0)) cb(); this.emit('drain') }
    setTimeout(): this { return this }
    setKeepAlive(): this { return this }
    unref(): this { return this }
    destroy(): this { this.emit('close'); return this }
  }
  const tick = () => new Promise(r => setImmediate(r))

  async function interleaved(maxGapRanges?: number) {
    const sock = new FakeSocket()
    const gaps: [number, number, boolean][] = []
    const f = forwarder({ proto: 'tcp', host: 'collector', port: 601 }, {
      queueMax: 10, maxGapRanges, onGap: (a, b, p) => gaps.push([a, b, p]), connect: () => sock as unknown as net.Socket,
    })
    sock.emit('connect')
    f.send(ev(1)); await tick()                                 // 1 written, the socket is full
    for (let i = 2; i <= 21; i++) f.send(ev(i))                 // 2..11 dropped, 12..21 wait
    await tick()
    sock.flush(); await tick()                                  // 12 written, full again
    f.send(ev(22)); f.send(ev(23)); await tick()                // 13 dropped
    sock.full = false
    sock.flush(); await tick()                                  // 14..23 written, the gaps reported
    return { gaps, written: sock.written, stats: f.stats() }
  }

  it('drops, a send, drops: two ranges, neither holding the sent seq', async () => {
    const { gaps, written } = await interleaved()
    expect(written).toEqual([1, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23])
    expect(gaps).toEqual([[2, 11, false], [13, 13, false]])
  })

  it('with the range list full the last range grows and says partial', async () => {
    const { gaps } = await interleaved(1)
    expect(gaps).toEqual([[2, 13, true]])
  })

  it('a collector that stops reading is left after stallMs, and the events are sent again', async () => {
    const c = await collector({ paused: true })
    const log = vi.fn()
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: c.port }, { stallMs: 300, retryMs: 20, log })
    for (let i = 1; i <= 4_000; i++) f.send(ev(i, { pad: 'x'.repeat(8_000) }))
    await vi.waitFor(() => expect(log.mock.calls.some(([l]) => /stopped reading/.test(l))).toBe(true), { timeout: 20_000 })
    await vi.waitFor(() => expect(c.connections()).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    for (const s of c.sockets) s.resume()
    await vi.waitFor(() => expect(new Set(c.frames.map(l => tail(l).seq)).size).toBe(4_000), { timeout: 30_000, interval: 50 })
    expect(f.stats().dropped).toBe(0)
  }, 60_000)

  it('a collector that accepts and resets at once: one log line, a growing backoff', async () => {
    const server = net.createServer(s => s.destroy())
    let connections = 0
    server.on('connection', () => connections++)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    closers.push(() => server.close())
    const log = vi.fn()
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }, { retryMs: 20, log })
    f.send(ev(1))
    await vi.waitFor(() => expect(connections).toBeGreaterThanOrEqual(4), { timeout: 15_000 })
    expect(log).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('close() stops reconnecting', async () => {
    const server = net.createServer(s => s.destroy())
    let connections = 0
    server.on('connection', () => connections++)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    closers.push(() => server.close())
    const f = forwarder({ proto: 'tcp', host: '127.0.0.1', port: (server.address() as net.AddressInfo).port }, { retryMs: 10 })
    f.send(ev(1))
    await vi.waitFor(() => expect(connections).toBeGreaterThanOrEqual(2), { timeout: 10_000 })
    f.close()
    const after = connections
    await new Promise(r => setTimeout(r, 300))
    expect(connections).toBeLessThanOrEqual(after + 1)            // at most the one already under way
    f.send(ev(2))
    expect(f.stats().queued).toBe(0)
  })

  it('an unresolvable host is a failure to retry, never a crash', async () => {
    const log = vi.fn()
    const f = forwarder({ proto: 'tcp', host: 'does-not-exist.invalid', port: 601 }, { retryMs: 20, log })
    f.send(ev(1))
    await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: 15_000 })
    expect(f.stats()).toMatchObject({ queued: 1, sent: 0 })
  }, 20_000)
})

describe('createForwarder over TLS', () => {
  let bundle: ReturnType<typeof generateCertBundle>
  beforeAll(() => { bundle = generateCertBundle('127.0.0.1', undefined, 1024) }, 30_000)

  it('refuses a collector whose certificate is not trusted', async () => {
    const c = await collector({ tls: { key: bundle.serverKey, cert: bundle.serverCert } })
    const log = vi.fn()
    const f = forwarder({ proto: 'tls', host: '127.0.0.1', port: c.port }, { retryMs: 20, log })
    f.send(ev(1))
    await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: 10_000 })
    expect(String(log.mock.calls[0][0])).toMatch(/certificate|self.signed|issuer/i)
    expect(c.frames).toEqual([])
    expect(f.stats()).toMatchObject({ queued: 1, sent: 0 })
  })

  it('sends framed events to a trusted collector', async () => {
    const c = await collector({ tls: { key: bundle.serverKey, cert: bundle.serverCert } })
    const f = forwarder({ proto: 'tls', host: '127.0.0.1', port: c.port }, {
      connect: t => tls.connect({ host: t.host, port: t.port, ca: bundle.caCert }),
    })
    f.send(ev(1)); f.send(ev(2))
    await vi.waitFor(() => expect(c.frames).toHaveLength(2), { timeout: 10_000 })
    expect(c.frames.map(l => tail(l).seq)).toEqual([1, 2])
  })
})

describe('createForwarder over UDP', () => {
  it('sends one datagram per event, not framed', async () => {
    const got: string[] = []
    const server = dgram.createSocket('udp4')
    server.on('message', m => got.push(m.toString('utf8')))
    await new Promise<void>(r => server.bind(0, '127.0.0.1', () => r()))
    closers.push(() => server.close())
    const f = forwarder({ proto: 'udp', host: '127.0.0.1', port: server.address().port })
    f.send(ev(1)); f.send(ev(2, { s: 'é' })); f.send(ev(3))
    await vi.waitFor(() => expect(got).toHaveLength(3), { timeout: 10_000 })
    expect(got.map(l => tail(l).seq)).toEqual([1, 2, 3])
    expect(got[0].startsWith('<110>1 ')).toBe(true)
  })

  it('a datagram too big is dropped and reported at once', async () => {
    const server = dgram.createSocket('udp4')
    const got: string[] = []
    server.on('message', m => got.push(m.toString('utf8')))
    await new Promise<void>(r => server.bind(0, '127.0.0.1', () => r()))
    closers.push(() => server.close())
    const onGap = vi.fn()
    const f = forwarder({ proto: 'udp', host: '127.0.0.1', port: server.address().port }, { onGap })
    f.send(ev(1, { pad: 'x'.repeat(70_000) }))
    await vi.waitFor(() => expect(onGap).toHaveBeenCalledWith(1, 1, false), { timeout: 10_000 })
    f.send(ev(2))
    await vi.waitFor(() => expect(got).toHaveLength(1), { timeout: 10_000 })
    expect(f.stats()).toEqual({ queued: 0, sent: 1, dropped: 1 })
  })

  it('an unresolvable host is a failure to retry, never a crash', async () => {
    const log = vi.fn()
    const f = forwarder({ proto: 'udp', host: 'does-not-exist.invalid', port: 514 }, { retryMs: 20, log })
    f.send(ev(1))
    await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: 15_000 })
    expect(f.stats()).toMatchObject({ queued: 1, sent: 0 })
  }, 20_000)
})

describe('nothing keeps the process alive', () => {
  const run = (code: string) => new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', code], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    const kill = setTimeout(() => { child.kill(); reject(new Error('the process did not exit')) }, 15_000)
    child.on('exit', c => { clearTimeout(kill); resolve({ code: c, out }) })
  })
  // Held open until the first connect has failed, so the retry timer exists when the process is let go
  const script = (port: number, close: boolean) => `
    const hold = setTimeout(() => {}, 12000)
    import('./services/audit/syslog.ts').then(({ createForwarder }) => {
      let logged = false
      const f = createForwarder({ proto: 'tcp', host: '127.0.0.1', port: ${port} }, { retryMs: 10, log: () => {
        if (logged) return
        logged = true
        process.stdout.write('failed')
        ${close ? 'f.close()' : ''}
        clearTimeout(hold)
      } })
      f.send({ v: 1, seq: 1, at: new Date().toISOString(), action: 'x', outcome: 'ok', channel: 'system', actor: { sub: 'system' }, prev: '', hash: '' })
    })`

  it('with close() or without, a forwarder to a collector that is down', async () => {
    const port = await freePort()
    expect(await run(script(port, true))).toEqual({ code: 0, out: 'failed' })
    expect(await run(script(port, false))).toEqual({ code: 0, out: 'failed' })
  }, 40_000)
})

describe('the writer and recordEvent', () => {
  let dir: string
  beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit') })
  afterEach(() => {
    stopAuditForwarding()
    setAuditWriterForTests(null)
    delete process.env.AUDIT_DIR; delete process.env.AUDIT_SYSLOG
    fs.rmSync(path.dirname(dir), { recursive: true, force: true })
  })
  const input = { action: 'sandbox.create', outcome: 'ok' as const, channel: 'api' as const, actor: { sub: 'alice' } }
  const fileEvents = (): AuditEvent[] => fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
    .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)))

  it('onWrite sees every written event, the writer\'s own audit.gap too, and cannot break a write', async () => {
    let fail = true
    const seen: string[] = []
    const w = createAuditWriter({
      dir, log: () => {},
      append: (file, text) => { if (fail) throw new Error('disk full'); fs.appendFileSync(file, text) },
      onWrite: e => { seen.push(e.action); throw new Error('callback broke') },
    })
    expect(await w.record(input)).toBeNull()
    fail = false
    expect(await w.record(input)).toMatchObject({ seq: 2, action: 'sandbox.create' })
    expect(seen).toEqual(['audit.gap', 'sandbox.create'])
  })

  it('recordEvent forwards the written event when AUDIT_SYSLOG is set', async () => {
    const c = await collector()
    process.env.AUDIT_DIR = dir
    process.env.AUDIT_SYSLOG = `tcp://127.0.0.1:${c.port}`
    setAuditWriterForTests(null)
    const written = await recordEvent(input)
    await vi.waitFor(() => expect(c.frames).toHaveLength(1), { timeout: 10_000 })
    expect(tail(c.frames[0])).toEqual(written)
  })

  it('the daily tick sends the head as an audit.head event, only when forwarding is on', async () => {
    process.env.AUDIT_DIR = dir
    setAuditWriterForTests(null)
    const first = await recordEvent(input)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    auditTick(new Date('2026-12-15T12:00:00Z'))
    await new Promise(r => setTimeout(r, 50))
    expect(fileEvents().map(e => e.action)).toEqual(['sandbox.create'])

    const c = await collector()
    process.env.AUDIT_SYSLOG = `tcp://127.0.0.1:${c.port}`
    auditTick(new Date('2026-12-15T12:00:00Z'))
    await vi.waitFor(() => expect(c.frames).toHaveLength(1), { timeout: 10_000 })
    const head = tail(c.frames[0])
    expect(head).toMatchObject({ action: 'audit.head', channel: 'system', actor: SYSTEM, outcome: 'ok', detail: { seq: first!.seq, hash: first!.hash } })
    expect(fileEvents().map(e => e.action)).toEqual(['sandbox.create', 'audit.head'])
    vi.restoreAllMocks()
  })

  it('records one audit.forward_gap for what the queue dropped, and forwards it', async () => {
    const port = await freePort()
    process.env.AUDIT_DIR = dir
    process.env.AUDIT_SYSLOG = `tcp://127.0.0.1:${port}`
    setAuditWriterForTests(null)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let last: AuditEvent | null = null
    for (let i = 0; i < 10_005; i++) last = await recordEvent(input)
    const c = await collector({ port })
    await vi.waitFor(() => expect(c.frames.some(l => tail(l).action === 'audit.forward_gap')).toBe(true), { timeout: 20_000, interval: 50 })
    const gaps = fileEvents().filter(e => e.action === 'audit.forward_gap')
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({ channel: 'system', actor: SYSTEM, outcome: 'ok', detail: { from_seq: 1, to_seq: 5 } })
    expect(last!.seq).toBe(10_005)
    vi.restoreAllMocks()
  }, 60_000)
})
