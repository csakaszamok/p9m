import { describe, it, expect, afterEach, vi } from 'vitest'
import net from 'node:net'
import tls from 'node:tls'
import forge from 'node-forge'
import { classifyFirstBytes, startTcpGateway } from '../../services/tcpGateway'

/** A self-signed certificate; the clients trust it by name (ca), so the certificate is checked, not skipped. */
function selfSigned(cn: string, names: string[] = [cn]) {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey; cert.serialNumber = '01'
  cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 86400e3)
  cert.setSubject([{ name: 'commonName', value: cn }]); cert.setIssuer([{ name: 'commonName', value: cn }])
  cert.setExtensions([{ name: 'subjectAltName', altNames: names.map(value => ({ type: 2, value })) }])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) }
}
const creds = selfSigned('*.lvh.me')
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])
const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!() })

/** An echo server standing in for the sandbox's port; records what it received. */
async function echo(): Promise<{ port: number; got: () => string }> {
  let got = ''
  const s = net.createServer(sock => sock.on('data', d => { got += d.toString(); sock.write(d) }))
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
  return { port: (s.address() as net.AddressInfo).port, got: () => got }
}
async function gateway(resolve: (sni: string, signal: AbortSignal) => Promise<{ host: string; port: number } | null>, firstBytesTimeoutMs?: number) {
  const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve, firstBytesTimeoutMs, log: () => {} })
  closers.push(() => g.close())
  return (g.address() as net.AddressInfo).port
}
const roundTrip = (sock: tls.TLSSocket, text: string) => new Promise<string>(r => { sock.once('data', d => r(d.toString())); sock.write(text) })

describe('classifyFirstBytes', () => {
  it('tells TLS, a Postgres SSLRequest and anything else apart, and asks for more when short', () => {
    expect(classifyFirstBytes(Buffer.from([0x16, 0x03, 0x01]))).toBe('tls')
    expect(classifyFirstBytes(SSL_REQUEST)).toBe('postgres')
    expect(classifyFirstBytes(Buffer.from([0, 0, 0, 8]))).toBe('more')
    expect(classifyFirstBytes(Buffer.from('GET / HTTP/1.1\r\n'))).toBe('other')
  })
})

describe('startTcpGateway', () => {
  it('terminates TLS, routes by SNI and pipes both ways', async () => {
    const target = await echo()
    const seen: string[] = []
    const port = await gateway(async sni => { seen.push(sni); return { host: '127.0.0.1', port: target.port } })
    const sock = tls.connect({ port, host: '127.0.0.1', servername: 'shop-db-port5432-tcp.lvh.me', ca: creds.cert })
    closers.push(() => sock.destroy())
    await new Promise(r => sock.once('secureConnect', r))
    expect(await roundTrip(sock, 'ping')).toBe('ping')
    expect(seen).toEqual(['shop-db-port5432-tcp.lvh.me'])
    expect(target.got()).toBe('ping')
  })

  it("tells resolve the connection's address (what the socket says)", async () => {
    const target = await echo()
    const from: Array<string | null> = []
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, log: () => {}, resolve: async (_sni, _signal, ip) => { from.push(ip); return { host: '127.0.0.1', port: target.port } } })
    closers.push(() => g.close())
    const sock = tls.connect({ port: (g.address() as net.AddressInfo).port, host: '127.0.0.1', servername: 'shop-db-tcp.lvh.me', ca: creds.cert })
    closers.push(() => sock.destroy())
    await new Promise(r => sock.once('secureConnect', r))
    expect(await roundTrip(sock, 'ping')).toBe('ping')
    expect(from).toEqual(['127.0.0.1'])
  })

  it('answers a Postgres SSLRequest with S, then does TLS', async () => {
    const target = await echo()
    const port = await gateway(async () => ({ host: '127.0.0.1', port: target.port }))
    const raw = net.connect(port, '127.0.0.1'); closers.push(() => raw.destroy())
    await new Promise(r => raw.once('connect', r))
    raw.write(SSL_REQUEST)
    const answer = await new Promise<string>(r => raw.once('data', d => r(d.toString())))
    expect(answer).toBe('S')
    const sock = tls.connect({ socket: raw, servername: 'shop-db-tcp.lvh.me', ca: creds.cert })
    await new Promise(r => sock.once('secureConnect', r))
    expect(await roundTrip(sock, 'startup')).toBe('startup')
  })

  it('closes connections it does not know, or that send no first bytes in time', async () => {
    const port = await gateway(async () => null, 300)
    const sock = tls.connect({ port, host: '127.0.0.1', servername: 'nobody-tcp.lvh.me', ca: creds.cert })
    sock.on('error', () => {})
    await new Promise(r => sock.once('close', r))
    const plain = net.connect(port, '127.0.0.1'); plain.on('error', () => {}); plain.write('GET / HTTP/1.1\r\n\r\n')
    await new Promise(r => plain.once('close', r))
    const silent = net.connect(port, '127.0.0.1'); silent.on('error', () => {})
    const t0 = Date.now(); await new Promise(r => silent.once('close', r))
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  it('closes a client that stalls in the middle of the handshake (1 byte of TLS, or SSLRequest then silence)', async () => {
    const port = await gateway(async () => null, 400)
    for (const first of [Buffer.from([0x16]), Buffer.from([0x16, 0x03, 0x01, 0x00, 0xc8, 0x01]), SSL_REQUEST]) {
      const s = net.connect(port, '127.0.0.1'); s.on('error', () => {})
      s.resume() // read the S the gateway answers, or 'close' is never emitted
      await new Promise(r => s.once('connect', r))
      s.write(first)
      const t0 = Date.now()
      await new Promise(r => s.once('close', r))
      expect(Date.now() - t0, first.toString('hex')).toBeLessThan(3000)
    }
  })

  it('a certificate it cannot use closes each connection, said once, and nothing is thrown', async () => {
    const lines: string[] = [], thrown: unknown[] = []
    const onThrow = (e: unknown) => { thrown.push(e) }
    const before = process.listeners('uncaughtException')
    process.removeAllListeners('uncaughtException'); process.on('uncaughtException', onThrow)
    try {
      const g = await startTcpGateway({ port: 0, host: '127.0.0.1', cert: creds.cert, key: selfSigned('other').key, resolve: async () => null, log: l => lines.push(l), firstBytesTimeoutMs: 1000 })
      closers.push(() => g.close())
      const port = (g.address() as net.AddressInfo).port
      for (const first of [null, SSL_REQUEST]) {
        await new Promise<void>(r => {
          const start = Date.now()
          const raw = net.connect(port, '127.0.0.1', () => { if (first) raw.write(first); else tls.connect({ socket: raw, servername: 'a-tcp.lvh.me' }).on('error', () => {}) })
          raw.on('data', () => { tls.connect({ socket: raw, servername: 'a-tcp.lvh.me' }).on('error', () => {}) })
          raw.on('error', () => {}); raw.on('close', () => { expect(Date.now() - start).toBeLessThan(900); r() })
        })
      }
    } finally { process.removeListener('uncaughtException', onThrow); for (const l of before) process.on('uncaughtException', l) }
    expect(thrown).toEqual([])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/key values mismatch/)
  })

  it('reports a port it cannot listen on instead of crashing', async () => {
    const taken = net.createServer(); await new Promise<void>(r => taken.listen(0, '127.0.0.1', r)); closers.push(() => taken.close())
    const port = (taken.address() as net.AddressInfo).port
    await expect(startTcpGateway({ port, host: '127.0.0.1', ...creds, resolve: async () => null, log: () => {} })).rejects.toThrow(/EADDRINUSE/)
  })

  it('refuses new connections while too many are waiting for a target', async () => {
    const pending: Array<() => void> = []
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, log: () => {}, maxPending: 2,
      resolve: () => new Promise(r => pending.push(() => r(null))) })
    closers.push(() => { pending.forEach(p => p()); g.close() })
    const port = (g.address() as net.AddressInfo).port
    const open = () => { const s = tls.connect({ port, host: '127.0.0.1', servername: 'x-tcp.lvh.me', ca: creds.cert }); s.on('error', () => {}); closers.push(() => s.destroy()); return s }
    const a = open(), b = open()
    await Promise.all([a, b].map(s => new Promise(r => s.once('secureConnect', r))))
    await new Promise(r => setTimeout(r, 100))
    const c = open()
    await new Promise(r => c.once('close', r))
    expect(pending.length).toBe(2)
  })

  it('tells resolve when the client has gone, so it can stop waiting', async () => {
    let signal: AbortSignal | undefined
    const port = await gateway((_sni, s) => { signal = s; return new Promise(() => {}) })
    const sock = tls.connect({ port, host: '127.0.0.1', servername: 'slow-tcp.lvh.me', ca: creds.cert })
    sock.on('error', () => {})
    await new Promise(r => sock.once('secureConnect', r))
    await new Promise(r => setTimeout(r, 50))
    expect(signal?.aborted).toBe(false)
    sock.destroy()
    await new Promise(r => setTimeout(r, 200))
    expect(signal?.aborted).toBe(true)
  })

  it('a client that leaves while the target is being resolved leaves nothing behind', async () => {
    let release: () => void = () => {}
    const target = await echo()
    const port = await gateway(() => new Promise(r => { release = () => r({ host: '127.0.0.1', port: target.port }) }))
    const sock = tls.connect({ port, host: '127.0.0.1', servername: 'slow-tcp.lvh.me', ca: creds.cert })
    sock.on('error', () => {})
    await new Promise(r => sock.once('secureConnect', r))
    sock.destroy()
    await new Promise(r => setTimeout(r, 100))
    release()
    await new Promise(r => setTimeout(r, 200))
    expect(target.got()).toBe('')
  })
})

describe('keepAlive (SSH)', () => {
  it('is told when bytes last went through, and stopped when the connection closes', async () => {
    const target = await echo()
    let lastTraffic: (() => number) | undefined, name = '', stopped = false
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, log: () => {},
      resolve: async () => ({ host: '127.0.0.1', port: target.port }),
      keepAlive: (sni, last) => { name = sni; lastTraffic = last; return () => { stopped = true } } })
    closers.push(() => g.close())
    const sock = tls.connect({ port: (g.address() as net.AddressInfo).port, host: '127.0.0.1', servername: 'shop-shell-tcp.lvh.me', ca: creds.cert })
    closers.push(() => sock.destroy())
    await new Promise(r => sock.once('secureConnect', r))
    expect(await roundTrip(sock, 'ls')).toBe('ls')
    expect(name).toBe('shop-shell-tcp.lvh.me')
    const idle = lastTraffic!()
    await new Promise(r => setTimeout(r, 120))
    expect(lastTraffic!()).toBe(idle)   // open, nothing sent: no traffic
    expect(await roundTrip(sock, 'ls')).toBe('ls')
    expect(lastTraffic!()).toBeGreaterThanOrEqual(idle + 100)
    expect(stopped).toBe(false)
    sock.destroy()
    await vi.waitFor(() => expect(stopped).toBe(true))
  })
})

describe('a client that reads slowly', () => {
  // The other side sends its answer and closes at once
  const much = Buffer.alloc(3_000_000, 'x')
  const read = (port: number, servername: string) => new Promise<number>(resolve => {
    let got = 0
    const c = tls.connect({ port, host: '127.0.0.1', servername, rejectUnauthorized: false })
    c.on('error', () => {}).on('data', d => { got += d.length; c.pause(); setTimeout(() => c.resume(), 1) }).on('close', () => resolve(got))
    closers.push(() => c.destroy())
  })
  async function listening(s: net.Server) {
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
    return (s.address() as net.AddressInfo).port
  }
  it('gets all of the answer at a -tcp address', async () => {
    const up = await listening(net.createServer(s => { s.on('error', () => {}); s.end(much) }))
    expect(await read(await gateway(async () => ({ host: '127.0.0.1', port: up })), 'shop-tcp.lvh.me')).toBe(much.length)
  })
  it('gets all of the answer at a -docker address', async () => {
    const up = await listening(tls.createServer(creds, s => { s.on('error', () => {}); s.end(much) }))
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: async () => null, log: () => {},
      passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve: async () => ({ host: '127.0.0.1', port: up }) } })
    closers.push(() => g.close())
    expect(await read((g.address() as net.AddressInfo).port, 'shop-docker.lvh.me')).toBe(much.length)
  })
})

describe('passthrough (-docker names)', () => {
  // The sandbox's dockerd; valid for the -docker name the client asks for, as a real one is for its context
  const upstreamCreds = selfSigned('dockerd.internal', ['shop-docker.lvh.me'])
  async function tlsUpstream(): Promise<number> {
    const s = tls.createServer({ key: upstreamCreds.key, cert: upstreamCreds.cert }, sock => sock.end('dockerd says hi'))
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
    return (s.address() as net.AddressInfo).port
  }
  async function gw(resolve: (sni: string) => Promise<{ host: string; port: number } | null>, firstBytesTimeoutMs?: number) {
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: async () => null, firstBytesTimeoutMs, log: () => {},
      passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve } })
    closers.push(() => g.close())
    return (g.address() as net.AddressInfo).port
  }

  it('passes the TLS stream through untouched: the client sees the upstream certificate', async () => {
    const up = await tlsUpstream()
    const port = await gw(async () => ({ host: '127.0.0.1', port: up }))
    const got = await new Promise<{ cn: string; body: string }>((resolve, reject) => {
      const c = tls.connect({ port, host: '127.0.0.1', servername: 'shop-docker.lvh.me', ca: upstreamCreds.cert }, () => {
        const cn = String(c.getPeerCertificate().subject.CN)
        let body = ''; c.on('data', d => (body += d)); c.on('end', () => resolve({ cn, body }))
      })
      c.on('error', reject)
    })
    expect(got).toEqual({ cn: 'dockerd.internal', body: 'dockerd says hi' })
  })

  it('closes a -docker connection without a target, and one that stalls in its first bytes', async () => {
    const port = await gw(async () => null, 300)
    const closes = (fn: (s: net.Socket) => void) => new Promise<boolean>(resolve => {
      const s = net.connect(port, '127.0.0.1', () => fn(s)); s.on('close', () => resolve(true)); s.on('error', () => {})
    })
    expect(await closes(s => { const c = tls.connect({ socket: s, servername: 'nope-docker.lvh.me', ca: creds.cert }); c.on('error', () => {}) })).toBe(true)
    expect(await closes(s => s.write(Buffer.from([0x16, 0x03])))).toBe(true)
  })

  it('tells keepAlive when bytes last went through, in either direction', async () => {
    const s = tls.createServer({ key: upstreamCreds.key, cert: upstreamCreds.cert }, sock => sock.on('data', d => sock.write(d)))
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close())
    const up = (s.address() as net.AddressInfo).port
    let lastTraffic: (() => number) | undefined
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: async () => null, log: () => {},
      passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve: async () => ({ host: '127.0.0.1', port: up }),
        keepAlive: (_sni, last) => { lastTraffic = last; return () => {} } } })
    closers.push(() => g.close())
    const c = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const t = tls.connect({ port: (g.address() as net.AddressInfo).port, host: '127.0.0.1', servername: 'shop-docker.lvh.me', ca: upstreamCreds.cert }, () => resolve(t))
      t.on('error', reject)
    })
    await new Promise(r => setTimeout(r, 50))
    const afterHandshake = lastTraffic!()
    await new Promise(r => setTimeout(r, 120))
    expect(lastTraffic!()).toBe(afterHandshake)   // open, nothing sent: no traffic
    expect(await roundTrip(c, 'docker ps')).toBe('docker ps')
    expect(lastTraffic!()).toBeGreaterThanOrEqual(afterHandshake + 100)
    c.destroy()
  })

  // Docker Desktop reconnects in a loop to a sleeping sandbox's context: one line, not one per attempt
  it('says a -docker name has no target once in a while, not on every connection', async () => {
    const lines: string[] = []
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: async () => null, log: l => lines.push(l),
      passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve: async () => null } })
    closers.push(() => g.close())
    const port = (g.address() as net.AddressInfo).port
    for (let i = 0; i < 3; i++) {
      await new Promise<void>(resolve => {
        const c = tls.connect({ port, host: '127.0.0.1', servername: 'shop-docker.lvh.me', ca: creds.cert })
        c.on('error', () => {}); c.on('close', () => resolve())
      })
    }
    expect(lines.filter(l => l.includes('shop-docker.lvh.me')).length).toBe(1)
  })

  it('closed: open connections end within a second or two, new ones at once, and nobody is looked up; open again after', async () => {
    const target = await echo()
    let closed = false, asked = 0
    const to = async () => { asked++; return { host: '127.0.0.1', port: target.port } }
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, closed: () => closed, resolve: to, log: () => {}, passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve: to } })
    closers.push(() => g.close())
    const port = (g.address() as net.AddressInfo).port
    const connect = () => { const c = tls.connect({ port, host: '127.0.0.1', servername: 'shop-db-tcp.lvh.me', ca: creds.cert }); c.on('error', () => {}); closers.push(() => c.destroy()); return c }
    const ended = (c: net.Socket) => new Promise<void>(r => c.once('close', () => r()))
    const first = connect()
    await new Promise(r => first.once('secureConnect', r))
    expect(await roundTrip(first, 'ping')).toBe('ping')
    // The sandbox's own TLS would answer there: bytes that went through are enough
    const docker = net.connect(port, '127.0.0.1'); docker.on('error', () => {}); closers.push(() => docker.destroy())
    closed = true
    await Promise.all([ended(first), ended(docker)])
    const before = asked
    await ended(connect())
    expect(asked).toBe(before)
    closed = false
    const again = connect()
    await new Promise(r => again.once('secureConnect', r))
    expect(await roundTrip(again, 'pong')).toBe('pong')
  })

  it.each(['shop-docker', 'shop-db-tcp'])('%s: a slow reader gets the last bytes too, though the sandbox has closed', async name => {
    const all = 4 * 1024 * 1024, big = Buffer.alloc(all, 'x')
    const send = (s: net.Socket) => { s.on('error', () => {}); s.end(big) }
    const plain = net.createServer(send), dockerd = tls.createServer(creds, send)
    for (const s of [plain, dockerd]) { await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); closers.push(() => s.close()) }
    const at = (s: net.Server) => async () => ({ host: '127.0.0.1', port: (s.address() as net.AddressInfo).port })
    const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: at(plain), log: () => {}, passthrough: { match: sni => sni.includes('-docker.'), resolve: at(dockerd) } })
    closers.push(() => g.close())
    const c = tls.connect({ port: (g.address() as net.AddressInfo).port, host: '127.0.0.1', servername: `${name}.lvh.me`, ca: creds.cert })
    closers.push(() => c.destroy())
    let got = 0
    const over = new Promise<void>(r => { c.once('close', () => r()); c.once('error', () => r()) })
    c.on('data', d => { got += d.length; c.pause(); setTimeout(() => c.resume(), 1) })
    await over
    expect(got).toBe(all)
  }, 30_000)

  it('other names still go the terminating way', async () => {
    const target = await echo()
    const port = await (async () => {
      const g = await startTcpGateway({ port: 0, host: '127.0.0.1', ...creds, resolve: async () => ({ host: '127.0.0.1', port: target.port }), log: () => {},
        passthrough: { match: sni => sni.endsWith('-docker.lvh.me'), resolve: async () => null } })
      closers.push(() => g.close()); return (g.address() as net.AddressInfo).port
    })()
    const sock = await new Promise<tls.TLSSocket>(r => { const c = tls.connect({ port, host: '127.0.0.1', servername: 'shop-db-tcp.lvh.me', ca: creds.cert }, () => r(c)) })
    expect(await roundTrip(sock, 'ping')).toBe('ping')
    sock.destroy()
  })
})


describe('while everybody has to show a certificate', () => {
  const root = selfSigned('the CA'), foreign = selfSigned('the CA')
  /** A client's, signed by that CA; days: until when */
  function client(by = root, days = 1) {
    const own = selfSigned('ann'), cert = forge.pki.certificateFromPem(own.cert)
    cert.setIssuer([{ name: 'commonName', value: 'the CA' }])
    cert.validity.notBefore = new Date(Date.now() - 2 * 86400e3); cert.validity.notAfter = new Date(Date.now() + days * 86400e3)
    cert.sign(forge.pki.privateKeyFromPem(by.key), forge.md.sha256.create())
    const pem = forge.pki.certificateToPem(cert)
    return { key: own.key, cert: pem, der: pem.replace(/-----[^-]+-----|\s/g, '') }
  }
  const good = client()
  /** What was asked, and a gateway that demands from the start on, or later */
  async function strict(o: { ca?: string | null } = {}) {
    const target = await echo(), lines: string[] = [], counted: string[] = [], resolved: Array<[string, string | null]> = []
    const is = { ca: o.ca === undefined ? root.cert : o.ca, counts: async (_: string): Promise<boolean> => true }
    const g = await startTcpGateway({
      port: 0, host: '127.0.0.1', ...creds, log: l => lines.push(l), ca: () => is.ca,
      counts: c => { counted.push(c); return is.counts(c) },
      resolve: async (sni, _signal, _ip, certificate) => { resolved.push([sni, certificate]); return { host: '127.0.0.1', port: target.port } },
      passthrough: { match: sni => sni.includes('-docker.'), resolve: async sni => { resolved.push([sni, null]); return { host: '127.0.0.1', port: target.port } } },
    })
    closers.push(() => g.close())
    return { port: (g.address() as net.AddressInfo).port, is, lines, counted, resolved, got: target.got }
  }
  /** What comes back for 'ping', or 'closed' */
  function knock(port: number, own: { key?: string; cert?: string } = {}, servername = 'shop-db-tcp.lvh.me', socket?: net.Socket) {
    const s = tls.connect({ ...(socket ? { socket } : { port, host: '127.0.0.1' }), servername, ca: creds.cert, key: own.key, cert: own.cert })
    closers.push(() => s.destroy())
    s.on('error', () => {})
    const said = new Promise<string>(r => { s.once('data', d => r(d.toString())); s.once('close', () => r('closed')) })
    s.once('secureConnect', () => s.write('ping'))
    return { s, said, ended: new Promise<void>(r => s.once('close', () => r())) }
  }

  it('one of the CA that counts gets through, and resolve hears which', async () => {
    const g = await strict()
    expect(await knock(g.port, good).said).toBe('ping')
    expect([g.counted, g.resolved]).toEqual([[good.der], [['shop-db-tcp.lvh.me', good.der]]])
  })
  it("none, another CA's, its own, an expired one, one not signed by the CA's key: nobody is asked about it, nothing is looked up", async () => {
    const g = await strict()
    for (const [what, own] of Object.entries({ none: {}, "another CA's": client(foreign), 'its own': selfSigned('ann'), expired: client(root, -1), 'signed by another key of the same name': client(foreign, 30) })) expect(await knock(g.port, own).said, what).toBe('closed')
    expect([g.counted, g.resolved, g.got()]).toEqual([[], [], ''])
  }, 15_000)
  it('revoked, or nobody says: nothing is looked up', async () => {
    const g = await strict()
    g.is.counts = async () => false
    expect(await knock(g.port, good).said).toBe('closed')
    g.is.counts = async () => { throw new Error('p9m-login is down') }
    expect(await knock(g.port, good).said).toBe('closed')
    expect([g.counted.length, g.resolved]).toEqual([2, []])
  })
  it('a Postgres client is asked the same after its SSLRequest', async () => {
    const g = await strict()
    const start = async (own?: { key: string; cert: string }) => {
      const raw = net.connect(g.port, '127.0.0.1'); raw.on('error', () => {})
      raw.write(SSL_REQUEST)
      expect((await new Promise<Buffer>(r => raw.once('data', r))).toString()).toBe('S')
      return knock(0, own, 'shop-db-tcp.lvh.me', raw).said
    }
    expect([await start(), await start(good)]).toEqual(['closed', 'ping'])
    expect(g.resolved).toHaveLength(1)
  })
  it("a name whose TLS is not ours is closed, whatever is shown, and strangers fill no log", async () => {
    const g = await strict()
    for (const own of [{}, good, good]) expect(await knock(g.port, own, 'shop-docker.lvh.me').said).toBe('closed')
    for (let i = 0; i < 3; i++) expect(await knock(g.port).said).toBe('closed')
    expect(g.resolved).toEqual([])
    expect(g.lines).toHaveLength(2)
  })
  it('turned on: what came in without one ends, what showed one stays, also when it is off again', async () => {
    const g = await strict({ ca: null })
    const without = knock(g.port, good), docker = net.connect(g.port, '127.0.0.1')
    docker.on('error', () => {}); closers.push(() => docker.destroy())
    expect([await without.said, g.counted]).toEqual(['ping', []])
    g.is.ca = root.cert
    await without.ended
    const shown = knock(g.port, good)
    expect(await shown.said).toBe('ping')
    g.is.ca = null
    await new Promise(r => setTimeout(r, 1_500))
    expect(await roundTrip(shown.s, 'pong')).toBe('pong')
  })
  it('revoked while it is open: it ends within ten seconds, and the others stay', async () => {
    const g = await strict(), other = client()
    const first = knock(g.port, good), second = knock(g.port, other)
    expect([await first.said, await second.said]).toEqual(['ping', 'ping'])
    const at = Date.now()
    g.is.counts = async c => c !== good.der
    await first.ended
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(await roundTrip(second.s, 'pong')).toBe('pong')
  }, 15_000)
  it('nobody says any more whether it counts: it stays for a moment, and ends within ten seconds', async () => {
    const g = await strict()
    // Not in step with the questions, which go out every three seconds: the longest wait for the next one
    await new Promise(r => setTimeout(r, 1_000))
    const c = knock(g.port, good)
    expect(await c.said).toBe('ping')
    const at = Date.now()
    g.is.counts = () => new Promise(() => {})
    await new Promise(r => setTimeout(r, 4_000))
    expect(await roundTrip(c.s, 'pong')).toBe('pong')
    await c.ended
    expect(Date.now() - at).toBeLessThan(10_000)
  }, 20_000)
  /** With names of a sandbox's Docker: they go on over TLS with keys of their own */
  async function withEngine(o: { ca?: string | null; key?: string } = {}) {
    const its = selfSigned('p9m-shop'), lines: string[] = [], resolved: string[] = [], is = { ca: o.ca === undefined ? root.cert : o.ca, strict: null as string | null, revoked: '' }
    const dockerd = tls.createServer({ ...its, ca: its.cert, requestCert: true, rejectUnauthorized: true }, s => { s.on('error', () => {}); s.pipe(s) })
    await new Promise<void>(r => dockerd.listen(0, '127.0.0.1', r)); closers.push(() => dockerd.close())
    const target = await echo()
    const g = await startTcpGateway({
      port: 0, host: '127.0.0.1', ...creds, log: l => lines.push(l), ca: () => is.strict, counts: async c => c !== is.revoked,
      resolve: async () => ({ host: '127.0.0.1', port: target.port }),
      engine: {
        match: sni => sni.includes('-docker-tcp.'), ca: () => is.ca,
        resolve: async (sni, _signal, certificate) => { resolved.push(certificate); return { host: '127.0.0.1', port: (dockerd.address() as net.AddressInfo).port, tls: { servername: 'p9m-shop', ca: its.cert, cert: its.cert, key: o.key ?? its.key } } },
      },
    })
    closers.push(() => g.close())
    return { port: (g.address() as net.AddressInfo).port, is, lines, resolved }
  }
  const DOCKER = 'shop-docker-tcp.lvh.me'

  it("a sandbox's Docker needs one in every mode; the other names only in strict", async () => {
    const g = await withEngine()
    for (const own of [{}, client(foreign), client(root, -1)]) expect(await knock(g.port, own, DOCKER).said).toBe('closed')
    expect([g.resolved, await knock(g.port).said]).toEqual([[], 'ping'])
    expect(await knock(g.port, good, DOCKER).said).toBe('ping')
    g.is.strict = root.cert
    expect([await knock(g.port).said, await knock(g.port, good, DOCKER).said, g.resolved]).toEqual(['closed', 'ping', [good.der, good.der]])
    g.is.strict = g.is.ca = null
    expect([await knock(g.port, good, DOCKER).said, await knock(g.port, good).said]).toEqual(['closed', 'ping'])
  })
  it("a sandbox's Docker, strict off: revoked while it is open, it ends within ten seconds; what asked for none stays", async () => {
    const g = await withEngine()
    const docker = knock(g.port, good, DOCKER), db = knock(g.port, good)
    expect([await docker.said, await db.said]).toEqual(['ping', 'ping'])
    const at = Date.now()
    g.is.revoked = good.der
    await docker.ended
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(await roundTrip(db.s, 'pong')).toBe('pong')
  }, 15_000)
  it("a sandbox's Docker whose keys are unusable: that connection ends, nothing is thrown, and no key is in the log", async () => {
    for (const key of ['', 'not a key', selfSigned('other').key]) {
      const g = await withEngine({ key })
      expect(await knock(g.port, good, DOCKER).said).toBe('closed')
      expect(await knock(g.port).said).toBe('ping')
      expect(g.lines.join('\n')).not.toMatch(/BEGIN|not a key/)
    }
  })
})
