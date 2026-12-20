import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import net from 'node:net'
import dgram from 'node:dgram'
import * as grpc from '@grpc/grpc-js'
import * as loader from '@grpc/proto-loader'
import packet from 'dns-packet'

/** One sandbox can not use up what all of them share: every limit per gateway beside the global ones. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-limits-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const { serveEgress } = await import('../../../services/egress/server')
const { forgetGateways } = await import('../../../services/egress/gateways')
const { writeState } = await import('../../../services/executor/egressFiles')
const seen = await import('../../../services/egress/seen')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

type Deps = NonNullable<Parameters<typeof serveEgress>[2]>

const S = 'p9m-a'
beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  const dir = path.join(root, 'sandboxes', 'admin', S)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'),
    'services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: 127.0.0.1 }\nnetworks:\n  default:\n    ipam:\n      config:\n        - subnet: 10.213.0.16/28\n')
  forgetSandboxDir()
  forgetGateways()
  seen.forget(S)
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: ['allowed.example.com', '*.cdn.example.net'].map(host => ({ host, by: 'a', role: 'user' as const, at: '2026-12-01T00:00:00.000Z' })) })
})

/** A server of its own for one test */
async function withServer(deps: Deps, f: (ports: { authz: number; log: number; inside: number; dns: number }) => Promise<void>): Promise<void> {
  const s = await serveEgress('127.0.0.1', { authz: 0, log: 0, inside: 0, dns: 0 }, deps)
  try { await f(s.ports) } finally { await s.close() }
}

/** An upstream answering A, or for names starting with "big" / "huge" TXT records of about 2 KB / 60 KB */
function upstream(q: Buffer): Buffer {
  const p = packet.decode(q)
  const name = p.questions![0].name
  const txt = (n: number) => Array.from({ length: n }, () => ({ name, type: 'TXT' as const, ttl: 60, data: 'x'.repeat(250) }))
  const answers = name.startsWith('huge') ? txt(230) : name.startsWith('big') ? txt(8) : [{ name, type: 'A' as const, ttl: 60, data: '93.184.216.34' }]
  return packet.encode({ type: 'response', id: p.id, questions: p.questions, answers })
}

let id = 1
const query = (name: string, edns?: number) => packet.encode({
  type: 'query', id: id++ % 65536, flags: packet.RECURSION_DESIRED, questions: [{ name, type: 'A', class: 'IN' }],
  ...(edns ? { additionals: [{ type: 'OPT', name: '.', udpPayloadSize: edns, extendedRcode: 0, ednsVersion: 0, flags: 0, flag_do: false, options: [] }] } : {}),
})
const rcode = (b: Buffer) => (packet.decode(b) as unknown as { rcode: string }).rcode
const framed = (b: Buffer) => { const len = Buffer.alloc(2); len.writeUInt16BE(b.length); return Buffer.concat([len, b]) }

function udp(port: number, b: Buffer, wait = 1000): Promise<Buffer | null> {
  return new Promise(resolve => {
    const s = dgram.createSocket('udp4')
    const t = setTimeout(() => { s.close(); resolve(null) }, wait)
    s.on('message', m => { clearTimeout(t); s.close(); resolve(m) })
    s.send(b, port, '127.0.0.1')
  })
}

/** Resolves with how long the server took to close the connection, or null if it did not within `within` ms */
function closedWithin(sock: net.Socket, within: number): Promise<number | null> {
  const t0 = Date.now()
  return new Promise(resolve => {
    const t = setTimeout(() => resolve(null), within)
    sock.on('close', () => { clearTimeout(t); resolve(Date.now() - t0) })
    sock.on('error', () => {})
  })
}
const connect = (port: number) => new Promise<net.Socket>(resolve => { const c = net.connect(port, '127.0.0.1', () => resolve(c)); c.on('error', () => {}) })

describe('DNS over UDP: the size the query allows', () => {
  it('512 bytes without EDNS, what it advertises up to 1232 with it: over that, TC and no records', async () => {
    await withServer({ resolve: async q => upstream(q) }, async ({ dns }) => {
      const plain = packet.decode((await udp(dns, query('big.cdn.example.net')))!)
      expect(plain.flag_tc).toBe(true)
      expect(plain.answers).toEqual([])
      const edns = packet.decode((await udp(dns, query('big.cdn.example.net', 4096)))!)
      expect(edns.flag_tc).toBe(true)
      const small = await udp(dns, query('a.cdn.example.net'))
      expect(packet.decode(small!).flag_tc).toBe(false)
      expect(packet.decode(small!).answers).toHaveLength(1)
    })
  })
  it('an answer under what EDNS advertises passes whole', async () => {
    const mid = async (q: Buffer) => {
      const p = packet.decode(q)
      return packet.encode({ type: 'response', id: p.id, questions: p.questions, answers: Array.from({ length: 3 }, () => ({ name: p.questions![0].name, type: 'TXT' as const, data: 'x'.repeat(250) })) })
    }
    await withServer({ resolve: mid }, async ({ dns }) => {
      const b = (await udp(dns, query('mid.cdn.example.net', 1232)))!
      expect(b.length).toBeGreaterThan(512)
      expect(packet.decode(b).flag_tc).toBe(false)
      expect(packet.decode((await udp(dns, query('mid.cdn.example.net')))!).flag_tc).toBe(true)
    })
  })
})

describe('DNS: answers in progress per gateway', () => {
  it('over the limit: REFUSED at once, never asked upstream', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const resolve = vi.fn(async (q: Buffer) => { await held; return upstream(q) })
    await withServer({ resolve, limits: { dnsPerPeer: 2 } }, async ({ dns }) => {
      const first = udp(dns, query('a.cdn.example.net'), 3000)
      const second = udp(dns, query('b.cdn.example.net'), 3000)
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
      const third = await udp(dns, query('c.cdn.example.net'))
      expect(rcode(third!)).toBe('REFUSED')
      expect(resolve).toHaveBeenCalledTimes(2)
      release()
      expect(rcode((await first)!)).toBe('NOERROR')
      expect(rcode((await second)!)).toBe('NOERROR')
    })
  })
})

describe('DNS over TCP: limits', () => {
  it('a frame over 512 bytes: closed', async () => {
    await withServer({ resolve: async q => upstream(q) }, async ({ dns }) => {
      const c = await connect(dns)
      const closed = closedWithin(c, 2000)
      const len = Buffer.alloc(2); len.writeUInt16BE(600)
      c.write(len)
      expect(await closed).not.toBeNull()
    })
  })
  it('a frame over 512 bytes while another question is being answered: closed at once', async () => {
    const resolve = vi.fn(() => new Promise<Buffer>(() => {}))
    await withServer({ resolve }, async ({ dns }) => {
      const c = await connect(dns)
      const closed = closedWithin(c, 1000)
      c.write(framed(query('a.cdn.example.net')))
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const len = Buffer.alloc(2); len.writeUInt16BE(0xffff)
      c.write(Buffer.concat([len, Buffer.alloc(1000)]))
      expect(await closed).not.toBeNull()
    })
  })
  it('more questions waiting than a client needs: closed', async () => {
    const resolve = vi.fn(() => new Promise<Buffer>(() => {}))
    await withServer({ resolve, limits: { tcpWaiting: 2 } }, async ({ dns }) => {
      const c = await connect(dns)
      const closed = closedWithin(c, 2000)
      c.write(Buffer.concat(['a', 'b', 'c', 'd', 'e'].map(n => framed(query(`${n}.cdn.example.net`)))))
      expect(await closed).not.toBeNull()
    })
  })
  it('idle: closed', async () => {
    await withServer({ resolve: async q => upstream(q), limits: { tcpIdleMs: 200 } }, async ({ dns }) => {
      const c = await connect(dns)
      expect(await closedWithin(c, 2000)).not.toBeNull()
    })
  })
  it('busy, past its lifetime: closed all the same', async () => {
    await withServer({ resolve: async q => upstream(q), limits: { tcpIdleMs: 300, tcpLifetimeMs: 800 } }, async ({ dns }) => {
      const c = await connect(dns)
      const closed = closedWithin(c, 3000)
      const every = setInterval(() => c.writable && c.write(framed(query('a.cdn.example.net'))), 100)
      try { expect(await closed).toBeGreaterThanOrEqual(700) } finally { clearInterval(every) }
    })
  })
  it('a client that does not read its answers: closed', async () => {
    await withServer({ resolve: async q => upstream(q), limits: { tcpLifetimeMs: 60_000, tcpIdleMs: 60_000 } }, async ({ dns }) => {
      const c = await connect(dns)
      c.pause()
      const closed = closedWithin(c, 8000)
      const every = setInterval(() => { if (c.writable) c.write(framed(query('huge.cdn.example.net'))) }, 5)
      try { expect(await closed).not.toBeNull() } finally { clearInterval(every) }
    })
  }, 15_000)
  it('connections per gateway: the one over the limit is closed at once', async () => {
    await withServer({ resolve: async q => upstream(q), limits: { tcpPerPeer: 2 } }, async ({ dns }) => {
      const a = await connect(dns), b = await connect(dns)
      const aClosed = closedWithin(a, 300), bClosed = closedWithin(b, 300)
      const c = await connect(dns)
      expect(await closedWithin(c, 1000)).not.toBeNull()
      expect(await aClosed).toBeNull()
      expect(await bClosed).toBeNull()
      a.destroy(); b.destroy()
    })
  })
})

describe('the inside page: connections per gateway', () => {
  it('the one over the limit is closed at once', async () => {
    await withServer({ limits: { insidePerPeer: 2 } }, async ({ inside }) => {
      const a = await connect(inside), b = await connect(inside)
      const aClosed = closedWithin(a, 300)
      const c = await connect(inside)
      expect(await closedWithin(c, 1000)).not.toBeNull()
      expect(await aClosed).toBeNull()
      a.destroy(); b.destroy()
    })
  })
})

describe('ext_authz lookups', () => {
  const auth = (grpc.loadPackageDefinition(loader.loadSync(path.join(__dirname, '../../../services/egress/proto/authz.proto'), { keepCase: true, defaults: true })) as any).envoy.service.auth.v3
  const checker = (port: number) => {
    const client = new auth.Authorization(`127.0.0.1:${port}`, grpc.credentials.createInsecure())
    const check = (ip: string, sni: string) => new Promise<number>((resolve, reject) => client.Check({ attributes: {
      destination: { address: { socket_address: { address: ip, port_value: 443 } } }, tls_session: { sni },
    } }, (err: Error | null, res: { status: { code: number } }) => err ? reject(err) : resolve(res.status.code)))
    return { check, close: () => client.close() }
  }

  it('the same name at once: one lookup', async () => {
    const lookup = vi.fn(async () => { await new Promise(r => setTimeout(r, 100)); return ['93.184.216.34'] })
    await withServer({ lookup }, async ({ authz }) => {
      const c = checker(authz)
      expect(await Promise.all([c.check('93.184.216.34', 'a.cdn.example.net'), c.check('93.184.216.34', 'a.cdn.example.net')])).toEqual([0, 0])
      expect(lookup).toHaveBeenCalledTimes(1)
      c.close()
    })
  })
  it('a failure and a mismatch are kept for a while: not asked again on every connection', async () => {
    const lookup = vi.fn(async (host: string) => { if (host.startsWith('fail')) throw new Error('ENOTFOUND'); return ['1.2.3.4'] })
    await withServer({ lookup }, async ({ authz }) => {
      const c = checker(authz)
      for (let i = 0; i < 3; i++) expect(await c.check('93.184.216.34', 'fail.cdn.example.net')).toBe(7)
      for (let i = 0; i < 3; i++) expect(await c.check('93.184.216.34', 'other.cdn.example.net')).toBe(7)
      expect(lookup).toHaveBeenCalledTimes(2)
      c.close()
    })
  })
  it('a failure is kept only a short while; an answer longer', async () => {
    const lookup = vi.fn(async (host: string) => { if (host.startsWith('fail')) throw new Error('timeout'); return ['1.2.3.4'] })
    await withServer({ lookup, limits: { lookupFailMs: 200, lookupTtlMs: 60_000 } }, async ({ authz }) => {
      const c = checker(authz)
      expect(await c.check('93.184.216.34', 'fail.cdn.example.net')).toBe(7)
      expect(await c.check('93.184.216.34', 'other.cdn.example.net')).toBe(7)
      await new Promise(r => setTimeout(r, 400))
      expect(await c.check('93.184.216.34', 'fail.cdn.example.net')).toBe(7)
      expect(await c.check('93.184.216.34', 'other.cdn.example.net')).toBe(7)
      expect(lookup.mock.calls.map(([h]) => h)).toEqual(['fail.cdn.example.net', 'other.cdn.example.net', 'fail.cdn.example.net'])
      c.close()
    })
  })
  it('lookups in progress per sandbox: over the cap, refused at once', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const lookup = vi.fn(async () => { await held; return ['93.184.216.34'] })
    await withServer({ lookup, limits: { lookupsPerSandbox: 1 } }, async ({ authz }) => {
      const c = checker(authz)
      const first = c.check('93.184.216.34', 'a.cdn.example.net')
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
      expect(await c.check('93.184.216.34', 'b.cdn.example.net')).toBe(7)
      expect(lookup).toHaveBeenCalledTimes(1)
      release()
      expect(await first).toBe(0)
      c.close()
    })
  })
})
