import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { checkTerminalUpgrade, type GateResult } from './terminalGate'
import { runTerminal, type TerminalDeps } from './terminalSession'
import type { TerminalResume } from './terminalResume'
import { clientAddress, takeCertificate } from './clientAddress'
import { takeInside } from './insideDoor'
import { cookieIn, SESSION_COOKIE } from './cookies'
import { executor } from './executor'
import { signedOut } from './login/asCaller'
import { LoginDownError } from './login/client'
import { takeProof, whileAllowed, withLogin } from './login/context'
import type { Principal } from './principal'
import { recordEvent, recordUnauthenticated } from './audit/index'
import { ANONYMOUS, outcomeOf } from './audit/event'
import type { Actor, Detail, Outcome } from './audit/event'
import { sandboxOwner } from './audit/owner'

interface Deps {
  check(url: string, headers: Record<string, string | string[] | undefined>): Promise<GateResult>
  run(ws: never, name: string, by: Principal, container?: string, resume?: TerminalResume): Promise<void>
  /** For tests: how often it is asked whether whoever opened it still may */
  lookAgainMs?: number
}

/** Each with a proof as of now (executor/client.ts): the wake before it may have taken longer than the upgrade's lasts, and they may have signed out */
const shellsOf = (by: Principal): Pick<TerminalDeps, 'openShell' | 'openContainerShell'> => ({
  openShell: (name, cols, rows) => executor().shell(by, name, { cols, rows }),
  openContainerShell: (name, container, cols, rows, resume) => executor().innerShell(by, name, { container, cols, rows, ...(resume ? { resume } : {}) }),
})

/** Browser terminals: /sandboxes/:name/terminal upgraded to a websocket (checked before the upgrade). */
export function attachTerminals(server: Server, deps: Deps = { check: checkTerminalUpgrade, run: (ws, name, by, container, resume) => runTerminal(ws, name, shellsOf(by), container, resume) }): void {
  // Terminal input is keystrokes and resizes: a bigger message is not one of ours
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    // Node takes its own error listener off the socket before 'upgrade': without one, a client
    // resetting the connection would be an unhandled error that takes the whole API down
    socket.on('error', () => socket.destroy())
    takeProof(req)
    // From inside nobody has a session
    takeInside(req)
    // Only the session cookie: a token opens no terminal. The shell is opened within it too, as the same caller. Any
    // other address is a 404 whoever asks: the login service is not asked
    const asked = nameIn(req.url) === undefined ? {} : { session: cookieIn(req.headers.cookie ?? '', SESSION_COOKIE) }
    void takeCertificate(req).then(certificate => withLogin({ ...asked, ...(certificate ? { certificate } : {}) }, () => upgrade(req, socket, head)))
  })

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const xff = req.headers['x-forwarded-for']
    const ip = clientAddress(req.socket.remoteAddress, Array.isArray(xff) ? xff.join(', ') : xff)
    // The audit log: never awaited, never in the way of the terminal
    const record = (action: string, outcome: Outcome, actor: Actor, name: string | undefined, detail?: Detail, status?: number): void => {
      try {
        const owner = name ? sandboxOwner(name) : undefined
        const event = {
          action, outcome, channel: 'api' as const, actor,
          ...(status ? { status } : {}),
          ...(ip && ip !== 'unknown' ? { ip: ip.slice(0, 100) } : {}),
          ...(name ? { target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) } } : {}),
          ...(detail ? { detail } : {}),
        }
        // A refusal can come from anyone: limited per address
        if (action === 'terminal.refused') recordUnauthenticated(event)
        else void recordEvent(event)
      } catch { /* never mind */ }
    }
    const gate = await deps.check(req.url ?? '/', req.headers)
      .catch((err: unknown) => err instanceof LoginDownError
        ? { ok: false as const, status: 503 as const, reason: err.message }
        : { ok: false as const, status: 404 as const, reason: 'Not found' })
    if (!gate.ok) {
      console.log(`[terminal] ${req.url}: refused ${gate.status} (${gate.reason}); origin=${req.headers.origin ?? '-'} host=${req.headers.host ?? '-'}`)
      // Only for a terminal's URL: any other upgrade is no terminal refused
      const name = nameIn(req.url)
      if (name) record('terminal.refused', outcomeOf(gate.status), ANONYMOUS, name, { why: gate.reason.slice(0, 200) }, gate.status)
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${gate.status} ${gate.reason.replace(/[\r\n]/g, ' ')}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    // The slot the gate reserved: given back whenever this connection ends, upgraded or not
    socket.once('close', gate.release)
    if (socket.destroyed) { gate.release(); return }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate()) // a malformed frame: drop this connection, not the server
      const where = gate.container ? `${gate.name}/${gate.container}` : gate.name
      console.log(`[terminal] ${where}: opened by ${gate.sub}${gate.resume ? ` (resume ${gate.resume.resume})` : ''}`)
      const actor: Actor = { sub: gate.sub, via: 'session' }
      const opened = Date.now()
      record('terminal.open', 'ok', actor, gate.name, gate.container ? { container: gate.container } : undefined)
      // The shell ends with the connection, which does not wait for the browser's own goodbye
      const stopLooking = whileAllowed(gate.by, () => {
        console.log(`[terminal] ${where}: ended: the certificate of ${gate.sub} does not count any more`)
        try { ws.send(JSON.stringify({ type: 'error', text: 'Your client certificate does not count any more: the terminal is closed' })); ws.close() } catch { /* gone */ }
        setTimeout(() => ws.terminate(), 500).unref()
      }, deps.lookAgainMs)
      ws.on('close', () => {
        stopLooking()
        console.log(`[terminal] ${where}: closed`)
        record('terminal.close', 'ok', actor, gate.name, { seconds: Math.round((Date.now() - opened) / 1000) })
      })
      deps.run(ws as never, gate.name, gate.by, gate.container, gate.resume).catch(err => {
        console.error(`[terminal] ${where}: ${err instanceof Error ? err.message : err}`)
        // Signed out while it woke: its proof could not be renewed
        const text = signedOut(err) ? 'You are signed out: sign in, then open the terminal again' : err instanceof Error ? err.message : String(err)
        try { ws.send(JSON.stringify({ type: 'error', text })); ws.close() } catch { /* gone */ }
      })
    })
  }
}

/** The sandbox a terminal upgrade's URL names; undefined for any other URL. */
function nameIn(url: string | undefined): string | undefined {
  const m = /^\/sandboxes\/([^/?]+)\/terminal(?:\?|$)/.exec(url ?? '')
  if (!m) return undefined
  try { return decodeURIComponent(m[1]).slice(0, 100) } catch { return undefined }
}
