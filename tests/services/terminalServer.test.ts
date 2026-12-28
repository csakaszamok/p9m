import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { attachTerminals } from '../../services/terminalServer'
import { runTerminal } from '../../services/terminalSession'
import { checkTerminalUpgrade } from '../../services/terminalGate'
import { setLoginForTests } from '../../services/login/index'
import { LoginDownError } from '../../services/login/client'
import { proofFor } from '../../services/login/context'
import { createSocketExecutor } from '../../services/executor/client'
import { setExecutorForTests } from '../../services/executor/index'
import type { Executor } from '../../services/executor/ops'
import { checked } from '../../services/executor/checks'
import { startExecutorServer } from '../../services/executor/server'
import type { Caller } from '../../services/executor/types'
import { Duplex, PassThrough } from 'node:stream'
import { WebSocket } from 'ws'
import { testProofs } from '../helpers/proofs'
import { testSocket } from '../helpers/testSocket'
import { tempAuditLog } from '../helpers/auditLog'

// Not strict: in strict the wake's own request to Traefik asks the login service for a certificate, and here its questions are counted
vi.mock('../../services/consoleTls', async orig => ({ ...(await orig<typeof import('../../services/consoleTls')>()), strictNow: () => false }))
vi.mock('../../services/access', () => ({ getOwnedMeta: vi.fn(async (_p: unknown, name: string) => ({ name })) }))

const UPGRADE = 'GET /sandboxes/p9m-a1/terminal HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
let server: http.Server | undefined
afterEach(() => new Promise<void>(r => (server ? server.close(() => r()) : r())))

async function start(gateDelayMs = 0) {
  const release = vi.fn()
  const run = vi.fn(async () => {})
  server = http.createServer((_req, res) => res.end('ok'))
  attachTerminals(server, {
    check: async () => { await new Promise(r => setTimeout(r, gateDelayMs)); return { ok: true as const, name: 'p9m-a1', sub: 'alice', by: { sub: 'alice', role: 'user' as const, via: 'session' as const }, release } },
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

  describe('who opens it', () => {
    const ask = vi.fn()
    beforeEach(() => {
      vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
      vi.spyOn(console, 'log').mockImplementation(() => {})
      ask.mockReset()
      setLoginForTests({ call: (async (_op: string, a: unknown) => ask(a)) as never })
    })
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
    /** The first line of the answer to an upgrade with these headers, through the real gate */
    async function upgrade(headers: string, run = vi.fn(async () => {}), path = '/sandboxes/p9m-a1/terminal', closed?: () => void) {
      server = http.createServer((_req, res) => res.end('ok'))
      attachTerminals(server, { check: checkTerminalUpgrade, run, lookAgainMs: 10 })
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
      const port = (server.address() as net.AddressInfo).port
      return new Promise<string>(resolve => {
        const c = net.connect(port, '127.0.0.1', () => c.write(UPGRADE.replace('/sandboxes/p9m-a1/terminal', path).replace('Host: a\r\n', `Host: a\r\n${headers}`)))
        // closed: it stays, and never answers the server's goodbye
        let got = ''
        c.on('data', d => { got += d; resolve(got.split('\r\n')[0]); if (!closed) c.destroy(); else if (got.includes('does not count any more')) closed() }); c.on('error', () => {})
        if (closed) c.on('close', closed)
      })
    }
    const own = 'Origin: http://a\r\nCookie: p9m_session=s\r\n'

    it('the login service down: 503; from another site it is a 403 all the same', async () => {
      ask.mockRejectedValue(new LoginDownError())
      expect(await upgrade(own)).toBe('HTTP/1.1 503 Sign-in is not available just now. Try again in a moment.')
      await new Promise<void>(r => server!.close(() => r()))
      expect(await upgrade(own.replace('http://a', 'https://evil.example'))).toBe('HTTP/1.1 403 Cross-site request rejected')
    })

    it('asks once, for the cookie alone (never the token beside it), and the shell is opened as that caller', async () => {
      ask.mockResolvedValue({ signedIn: true, proof: 'the-proof', principal: { sub: 'alice', role: 'user', via: 'session' }, session: { exp: 2e9, idleLeft: null } })
      const run = vi.fn(async () => { await new Promise(r => setTimeout(r, 5)); proofs.push(await proofFor({ sub: 'alice', role: 'user', via: 'session' })) })
      const proofs: string[] = []
      expect(await upgrade(`Authorization: Bearer p9m_x\r\n${own}`, run)).toBe('HTTP/1.1 101 Switching Protocols')
      await vi.waitFor(() => expect(proofs).toEqual(['the-proof']))
      expect(ask.mock.calls).toEqual([[{ session: 's' }]])
    })

    it('its certificate revoked: it says so and is cut, also from a browser that does not say goodbye', async () => {
      let required = false
      setLoginForTests({ call: (async (op: string) => op === 'prove'
        ? { signedIn: true, proof: 'the-proof', principal: { sub: 'alice', role: 'user', via: 'session' }, session: { exp: 2e9, idleLeft: null } }
        : { required, owner: null }) as never })
      const closed = vi.fn()
      expect(await upgrade(own, undefined, undefined, closed)).toBe('HTTP/1.1 101 Switching Protocols')
      await new Promise(r => setTimeout(r, 60))
      expect(closed).not.toHaveBeenCalled()
      required = true
      // Told, then cut
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2), { timeout: 3000 })
    })

    it('another address: 404 at once, the login service is not asked', async () => {
      ask.mockRejectedValue(new LoginDownError())
      for (const path of ['/', '/sandboxes/p9m-a1/terminal/x', '/sandboxes/p9m-a1/logs/stream', '/sandboxes/%zz/terminal']) {
        expect(await upgrade(own, undefined, path), path).toBe('HTTP/1.1 404 Not found')
        await new Promise<void>(r => server!.close(() => r()))
      }
      expect(ask).not.toHaveBeenCalled()
    })

    it('a token alone opens nothing', async () => {
      expect(await upgrade('Origin: http://a\r\nAuthorization: Bearer p9m_x\r\n')).toBe('HTTP/1.1 401 Sign in first')
      expect(ask).not.toHaveBeenCalled()
    })
  })

  describe('the shell, through the executor', () => {
    const ALICE = { sub: 'alice', role: 'user', via: 'session' } as const
    let close: (() => Promise<unknown>) | undefined
    let log: ReturnType<typeof tempAuditLog>, clients: WebSocket[]
    beforeEach(() => { log = tempAuditLog(); clients = [] })
    afterEach(async () => {
      vi.useRealTimers()
      // Each one's end is written before the next test's own log is there
      for (const c of clients) c.close()
      await vi.waitFor(async () => expect((await log.events()).filter(e => e.action === 'terminal.close')).toHaveLength(clients.length), { timeout: 5000 })
      log.close()
      vi.unstubAllEnvs(); vi.restoreAllMocks(); setExecutorForTests(null); await close?.()
    })

    /** A sleeping sandbox whose start takes tookMs by the clock; what the executor was asked, and by whom */
    async function open(tookMs: number, signedIn: () => boolean, query = '') {
      vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
      vi.spyOn(console, 'log').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.useFakeTimers({ toFake: ['Date'] })
      const l = testProofs()
      const ran: string[] = []
      let running = false
      const inner = {
        call: async (c: Caller, op: string) => {
          ran.push(`${c.role === 'system' ? c.task : c.sub} ${op}`)
          if (op === 'sandbox.state') return { status: running ? 'running' : 'exited' }
          if (op === 'sandbox.start') { vi.setSystemTime(Date.now() + tookMs); running = true; return { result: 'running' } }
          return null
        },
        shell: async (c: Caller) => { ran.push(`${c.sub} shell`); return { stream: new PassThrough(), resize: async () => {}, exitCode: async () => 0, kill: async () => {} } },
        innerShell: async (c: Caller, name: string, o: object) => {
          ran.push(`${c.sub} shell in ${name} ${JSON.stringify(o)}`)
          return { stream: new PassThrough(), resize: async (cols: number, rows: number) => { ran.push(`${cols}x${rows}`) }, exitCode: async () => 0, kill: async () => {} }
        },
      } as unknown as Executor
      const path = testSocket()
      const ex = await startExecutorServer({ path, exec: checked(inner, { ownerOf: () => 'alice' }), maxUpload: 1, proofs: l.proofs })
      close = () => ex.close()
      setExecutorForTests(createSocketExecutor({ path }))
      const asked = vi.fn(async () => signedIn() ? { signedIn: true, proof: l.prove(ALICE), principal: ALICE, session: { exp: 2e9, idleLeft: null } } : { signedIn: false })
      setLoginForTests({ call: asked } as never)
      server = http.createServer((_req, res) => res.end('ok'))
      attachTerminals(server)
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
      const at = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
      const ws = new WebSocket(`ws://${at}/sandboxes/p9m-a1/terminal${query}`, { headers: { origin: `http://${at}`, cookie: 'p9m_session=s' } })
      const said: Array<{ type: string; text?: string }> = []
      ws.on('message', d => { said.push(JSON.parse(String(d))) })
      ws.on('error', () => {})
      clients.push(ws)
      return { ran, said, asked, ws }
    }

    it('is opened as the person: the state and the wake before it are not', async () => {
      const t = await open(1000, () => true)
      await vi.waitFor(() => expect(t.said).toContainEqual({ type: 'status', text: 'connected' }))
      expect(t.ran.filter(r => !r.startsWith('tcp '))).toEqual(['alice shell'])
      expect(t.asked).toHaveBeenCalledTimes(1)
    })

    it("after a wake longer than its proof's life: the login service is asked again", async () => {
      const t = await open(70_000, () => true)
      await vi.waitFor(() => expect(t.said).toContainEqual({ type: 'status', text: 'connected' }))
      expect(t.ran).toContain('alice shell')
      expect(t.asked).toHaveBeenCalledTimes(2)
    })

    it('signed out while it woke: no shell, and it says so', async () => {
      let asks = 0
      const t = await open(70_000, () => ++asks === 1)
      await vi.waitFor(() => expect(t.said.at(-1)).toEqual({ type: 'error', text: 'You are signed out: sign in, then open the terminal again' }))
      expect(t.ran).not.toContain('alice shell')
      expect(t.asked).toHaveBeenCalledTimes(2)
    })

    it("a container's shell asks the same: signed out while it woke, none", async () => {
      let asks = 0
      const out = await open(70_000, () => ++asks === 1, '?container=web')
      await vi.waitFor(() => expect(out.said.at(-1)).toEqual({ type: 'error', text: 'You are signed out: sign in, then open the terminal again' }))
      expect(out.ran.filter(r => !r.startsWith('tcp '))).toEqual([])
      out.ws.close(); await close?.(); await new Promise<void>(r => server!.close(() => r()))
      vi.useRealTimers()
      const stays = await open(70_000, () => true, '?container=web')
      await vi.waitFor(() => expect(stays.said).toContainEqual({ type: 'status', text: 'connected' }))
      expect(stays.ran.filter(r => !r.startsWith('tcp '))).toEqual(['alice shell in p9m-a1 {"container":"web","cols":80,"rows":24}'])
      expect(stays.asked).toHaveBeenCalledTimes(2)
    })

    it.each(['', '?container=web'])('one that is open goes on when its person signs out, as long as it is open: typed, shown and resized %s', async query => {
      let signedIn = true
      const t = await open(1000, () => signedIn, query)
      await vi.waitFor(() => expect(t.said).toContainEqual({ type: 'status', text: 'connected' }))
      signedIn = false
      vi.setSystemTime(Date.now() + 3_600_000)
      t.ws.send(JSON.stringify({ type: 'input', data: 'still here' }))
      await vi.waitFor(() => expect(t.said).toContainEqual({ type: 'output', data: 'still here' }))
      if (query) {
        t.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
        await vi.waitFor(() => expect(t.ran).toContain('120x40'))
      }
      expect(t.ws.readyState).toBe(WebSocket.OPEN)
      expect(t.asked).toHaveBeenCalledTimes(1)
    })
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
      attachTerminals(server, { check: async () => ({ ok: true as const, name: 'p9m-a1', container: 'web', sub: 'alice@example.com', by: { sub: 'alice@example.com', role: 'user' as const, via: 'session' as const }, release }), run: vi.fn(async () => {}) })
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

describe('a tab that goes while its shell reads nothing', () => {
  it('is noticed although nothing is read from it: the shell ends', async () => {
    const kill = vi.fn(async () => {}), stream = new Duplex({ read() {}, write() {} })
    server = http.createServer()
    const by = { sub: 'alice', role: 'user' as const, via: 'session' as const }, handle = { stream, resize: async () => {}, exitCode: async () => 0, kill }
    attachTerminals(server, {
      check: async () => ({ ok: true as const, name: 'p9m-a1', sub: 'alice', by, release: () => {} }),
      run: (ws, name) => runTerminal(ws, name, { state: async () => ({ status: 'running' }), wake: async () => {}, openShell: async () => handle, openContainerShell: async () => handle, keepAlive: async () => {}, pingMs: 100 }),
    })
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    const tab = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/sandboxes/p9m-a1/terminal`)
    let said = ''
    tab.on('message', d => { said += String(d) }).on('error', () => {})
    await vi.waitFor(() => expect(said).toContain('connected'))
    for (let i = 0; i < 1000; i++) tab.send(JSON.stringify({ type: 'input', data: 'x'.repeat(8000) }))
    await vi.waitFor(() => expect(said).toContain('does not read what was pasted'), 5000)
    expect(kill).not.toHaveBeenCalled()
    tab.terminate()
    await vi.waitFor(() => expect(kill).toHaveBeenCalled(), 5000)
    expect(stream.destroyed).toBe(true)
  })
})
