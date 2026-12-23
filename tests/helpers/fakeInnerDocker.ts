import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { duplexPair, type Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import type { Carry } from '../../services/inner/carry'
import type { CertBundle } from '../../services/tls'

/** A sandbox's Docker: TLS with its own CA, which wants a client certificate of that CA */
export interface FakeDocker {
  port: number
  /** What was asked, in order */
  requests: string[]
  /** The client certificate each question came with */
  clients: string[]
  handshakes: number
  /** Connections open now */
  open: Set<net.Socket>
  /** Other keys from here on, for new connections */
  rekey(b: CertBundle): void
  close(): void
}

const files = (b: CertBundle) => ({ ca: b.caCert, cert: b.serverCert, key: b.serverKey })

/** shell: in place of the one that gives back what it gets */
export async function fakeDocker(b: CertBundle, answer: (req: IncomingMessage, res: ServerResponse) => void, shell?: (req: IncomingMessage, s: Duplex, head: Buffer) => void): Promise<FakeDocker> {
  const server = https.createServer({ ...files(b), requestCert: true, rejectUnauthorized: true }, (req, res) => {
    fake.requests.push(`${req.method} ${req.url}`)
    fake.clients.push((req.socket as TLSSocket).getPeerCertificate().fingerprint256)
    answer(req, res)
  })
  server.keepAliveTimeout = 0 // as dockerd: a quiet connection stays
  const fake: FakeDocker = {
    port: 0, requests: [], clients: [], handshakes: 0, open: new Set(),
    rekey: k => server.setSecureContext(files(k)),
    close: () => { for (const s of fake.open) s.destroy(); server.close() },
  }
  server.on('secureConnection', () => { fake.handshakes++ })
  server.on('tlsClientError', () => {})
  server.on('connection', (s: net.Socket) => { fake.open.add(s); s.on('error', () => {}); s.once('close', () => fake.open.delete(s)) })
  // A shell: bytes come back as they are; exec "bad": an error without end
  server.on('upgrade', (req, s: Duplex, head: Buffer) => {
    s.on('error', () => {})
    if (shell) return shell(req, s, head)
    if (req.url!.startsWith('/exec/bad/')) {
      s.write('HTTP/1.1 500 X\r\n\r\n')
      const more = () => { while (!s.destroyed && s.write('x'.repeat(64 * 1024))); }
      s.on('drain', more)
      return more()
    }
    s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n')
    s.pipe(s)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  fake.port = (server.address() as AddressInfo).port
  return fake
}

/** The web: connects where `at` says a sandbox is, and brings the connection back. Its own ends are in `raw` */
export function fakeCarrier(carry: Carry, at: Map<string, number>): { raw: Set<net.Socket>; asked: string[] } {
  const [ours, theirs] = duplexPair()
  const raw = new Set<net.Socket>(), asked: string[] = []
  theirs.on('data', (c: Buffer) => {
    for (const line of c.toString().split('\n').filter(Boolean)) {
      const { id, name } = JSON.parse(line) as { id: string; name: string }
      asked.push(name)
      const s = net.connect(at.get(name) ?? 1, '127.0.0.1')
      s.once('error', (err: NodeJS.ErrnoException) => { carry.carried(id, { error: err.code ?? 'ERROR' }) }) // as innerCarrier.ts
      s.once('connect', () => {
        raw.add(s)
        s.once('close', () => raw.delete(s))
        if (!carry.carried(id, s)) s.destroy()
      })
    }
  })
  carry.control(ours)
  return { raw, asked }
}
