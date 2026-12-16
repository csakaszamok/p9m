import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { attachTerminals } from '../../services/terminalServer'
import { tempAuditLog } from '../helpers/auditLog'

const UPGRADE = 'GET /sandboxes/p9m-a1/terminal HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
let server: http.Server | undefined
afterEach(() => new Promise<void>(r => (server ? server.close(() => r()) : r())))

async function start(gateDelayMs = 0) {
  const release = vi.fn()
  const run = vi.fn(async () => {})
  server = http.createServer((_req, res) => res.end('ok'))
  attachTerminals(server, {
    check: async () => { await new Promise(r => setTimeout(r, gateDelayMs)); return { ok: true as const, name: 'p9m-a1', sub: 'alice', release } },
    run,
  })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  const alive = () => new Promise<string>((resolve, reject) => http.get(`http://127.0.0.1:${port}/`, res => { let b = ''; res.on('data', d => { b += d }); res.on('end', () => resolve(b)) }).on('error', reject))
  return { port, release, run, alive }
}

describe('attachTerminals', () => {
  // Node takes its own error listener off the socket before 'upgrade': without one of ours,
  // a reset while the gate is still checking was an unhandled error that killed the API
  it('survives a client that resets the connection during the gate check', async () => {
    const { port, alive, release } = await start(100)
    const c = net.connect(port, '127.0.0.1', () => { c.write(UPGRADE); setTimeout(() => c.resetAndDestroy(), 20) })
    c.on('error', () => {})
    await new Promise(r => setTimeout(r, 300))
    expect(await alive()).toBe('ok')
    expect(release).toHaveBeenCalled() // the reserved slot is given back
  })

  // A malformed frame (here unmasked) makes ws emit 'error' on the socket: unhandled, it killed the API
  it('survives a malformed websocket frame', async () => {
    const { port, alive, run } = await start()
    const c = net.connect(port, '127.0.0.1', () => {
      c.write(UPGRADE)
      c.once('data', () => c.write(Buffer.from([0x81, 0x02, 0x68, 0x69])))
    })
    c.on('error', () => {})
    await new Promise(r => setTimeout(r, 300))
    expect(run).toHaveBeenCalled()
    expect(await alive()).toBe('ok')
    c.destroy()
  })

  it('refuses with the gate status and gives nothing away', async () => {
    server = http.createServer((_req, res) => res.end('ok'))
    attachTerminals(server, { check: async () => ({ ok: false as const, status: 403 as const, reason: 'Cross-site request rejected' }), run: vi.fn() })
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    const reply = await new Promise<string>(resolve => {
      const c = net.connect(port, '127.0.0.1', () => c.write(UPGRADE))
      let b = ''; c.on('data', d => { b += d }); c.on('close', () => resolve(b)); c.on('error', () => {})
    })
    expect(reply.split('\r\n')[0]).toBe('HTTP/1.1 403 Cross-site request rejected')
  })

  describe('the audit log', () => {
    let log: ReturnType<typeof tempAuditLog>
    beforeEach(() => { log = tempAuditLog(); vi.spyOn(console, 'log').mockImplementation(() => {}) })
    afterEach(() => { log.close(); vi.restoreAllMocks() })
    const until = async (n: number) => {
      for (let i = 0; i < 100 && (await log.events()).length < n; i++) await new Promise(r => setTimeout(r, 10))
      return log.events()
    }

    it('terminal.open when the upgrade is accepted, terminal.close with its seconds', async () => {
      const release = vi.fn()
      server = http.createServer((_req, res) => res.end('ok'))
      attachTerminals(server, { check: async () => ({ ok: true as const, name: 'p9m-a1', container: 'web', sub: 'alice@example.com', release }), run: vi.fn(async () => {}) })
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
      const port = (server.address() as net.AddressInfo).port
      const c = net.connect(port, '127.0.0.1', () => c.write(UPGRADE.replace('Host: a\r\n', 'Host: a\r\nCookie: p9m_session=s3cret-cookie\r\nX-Forwarded-For: 203.0.113.4\r\n')))
      c.on('error', () => {})
      const [open] = await until(1)
      expect(open).toMatchObject({ action: 'terminal.open', outcome: 'ok', channel: 'api', actor: { sub: 'alice@example.com', via: 'session' }, ip: '203.0.113.4', target: { kind: 'sandbox', name: 'p9m-a1' }, detail: { container: 'web' } })
      c.destroy()
      const [, close] = await until(2)
      expect(close).toMatchObject({ action: 'terminal.close', outcome: 'ok', actor: { sub: 'alice@example.com' }, target: { kind: 'sandbox', name: 'p9m-a1' } })
      expect(typeof close.detail?.seconds).toBe('number')
      expect(await log.text()).not.toContain('s3cret-cookie')
    })

    it.each([
      [403, 'Cross-site request rejected', 'denied'],
      [401, 'Sign in first', 'denied'],
      [429, 'At most 4 terminals at once', 'failed'],
      [404, 'Sandbox not found: p9m-a1', 'failed'],
    ] as const)('terminal.refused %i: the outcome its status gives, the status and why', async (status, reason, outcome) => {
      server = http.createServer((_req, res) => res.end('ok'))
      attachTerminals(server, { check: async () => ({ ok: false as const, status, reason }), run: vi.fn() })
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
      const port = (server.address() as net.AddressInfo).port
      await new Promise<void>(resolve => {
        const c = net.connect(port, '127.0.0.1', () => c.write(UPGRADE))
        c.on('data', () => {}); c.on('close', () => resolve()); c.on('error', () => {})
      })
      const [ev] = await until(1)
      expect(ev).toMatchObject({ action: 'terminal.refused', outcome, status, actor: { sub: 'anonymous' }, target: { kind: 'sandbox', name: 'p9m-a1' }, detail: { why: reason } })
    })

    it('terminal.refused is limited: 30 per address in 10 minutes', async () => {
      server = http.createServer((_req, res) => res.end('ok'))
      attachTerminals(server, { check: async () => ({ ok: false as const, status: 401, reason: 'Sign in first' }), run: vi.fn() })
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
      const port = (server.address() as net.AddressInfo).port
      for (let i = 0; i < 35; i++) {
        await new Promise<void>(resolve => {
          const c = net.connect(port, '127.0.0.1', () => c.write(UPGRADE))
          c.on('data', () => {}); c.on('close', () => resolve()); c.on('error', () => {})
        })
      }
      await until(35)
      expect((await log.events()).filter(e => e.action === 'terminal.refused')).toHaveLength(30)
    })
  })
})
