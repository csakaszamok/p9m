import dns from 'node:dns'
import type net from 'node:net'
import { createSocketForGateway } from '../login/client'
import { newBox } from '../login/box'
import type { ForGatewayApi } from '../login/forGateway'
import { FOR_GATEWAY_SOCKET, forGatewaySocketPath } from '../login/invitesSocket'
import { startTcpGateway } from '../tcpGateway'
import { startTrafficKeepAlive } from '../trafficKeepAlive'
import { createGatewayClient } from './client'
import { GATEWAY_NAME, GATEWAY_PORT } from './port'
import { gatewaySocketPath, type GatewayApi } from './wire'

/** The strict mode closes what is open here: within this, and the gateway's own second (tcpGateway.ts) */
const EVERY_MS = 2_000

/**
 * p9m-gateway: the sandboxes' -tcp and -docker addresses (services/tcpGateway.ts), apart from the web, which it asks about
 * nearly everything. Without an answer no new connection gets anywhere, and what is open stays, as it was closed or not: the
 * web's restart ends no SSH session. It listens once it has the certificate.
 *
 * In strict every connection has to show a certificate, and p9m-login itself says whether that counts, before the web is
 * asked for anything: who has none reaches this process and nothing behind it.
 *
 * A sandbox's Docker at <raw>-docker-tcp.<domain> takes a certificate in every mode, as nothing else signs its visitor in:
 * this process then goes on to the dockerd with the sandbox's own keys. It asks for them with each connection, by
 * p9m-login's signed word, and nobody on their way here can read them (login/box.ts).
 */
export function runGateway(o: { web: GatewayApi; login: ForGatewayApi; host: () => Promise<string>; port?: number; everyMs?: number; log?: (line: string) => void }): { stop(): void; server(): net.Server | null } {
  const { web, log = line => console.log(`[tcp] ${line}`) } = o
  let timer: NodeJS.Timeout, over = false, unanswered = false
  let closed = true, ca: string | null = null, engineCa: string | null = null, server: net.Server | null = null
  let pair: { id: string; key: string; cert: string } | null = null

  /** Tells the web of traffic every everyMs with any; now: at once too */
  const keepAwake = (through: boolean, everyMs: number, now: boolean) => (sni: string, lastTraffic: () => number) => {
    const tell = () => { web.call('traffic', { sni, through }).catch(() => { /* said in look */ }) }
    if (now) tell()
    return startTrafficKeepAlive(lastTraffic, tell, everyMs)
  }
  const resolve = (through: boolean) => async (sni: string, signal: AbortSignal, ip: string | null = null, certificate: string | null = null) => {
    try { return await web.call('resolve', { sni, ip, through, certificate }, signal) } catch (err) { if (signal.aborted) return null; throw err }
  }
  const box = newBox()
  const engine = async (sni: string, signal: AbortSignal, certificate: string) => {
    const pass = await o.login.call('pass', { certificate, to: box.to })
    if (!pass || signal.aborted) return null
    try {
      const at = await web.call('engine', { sni, pass }, signal)
      if (!at) return null
      // These three alone: who sealed it, the box does not say
      const { ca, cert, key } = JSON.parse(box.open(at.sealed, at.name)) as { ca: string; cert: string; key: string }
      return { host: at.host, port: at.port, tls: { servername: at.name, ca, cert, key } }
    } catch (err) { if (signal.aborted) return null; throw err }
  }
  const listen = async () => startTcpGateway({
    port: o.port ?? GATEWAY_PORT, host: await o.host(), log,
    // Read for each connection: the web may have another one after its restart
    get key() { return pair!.key }, get cert() { return pair!.cert },
    closed: () => closed,
    ca: () => ca,
    counts: certificate => o.login.call('counts', { certificate }),
    resolve: resolve(false),
    // SSH: at once, as the sandbox may be about to fall asleep, then every 20 s: an idle_timeout may be under a minute
    keepAlive: keepAwake(false, 20_000, true),
    engine: { match: sni => /^[^.]*-docker-tcp\./i.test(sni), ca: () => engineCa, resolve: engine, keepAlive: keepAwake(false, 60_000, false) },
    // <raw>-docker.<domain>: the sandbox's dockerd, TLS passed through untouched (its own CA and client certificates).
    // Awake while bytes go through (a build, `docker logs -f`), not for a connection that is only open
    passthrough: { match: sni => /^[^.]*-docker\./.test(sni), resolve: resolve(true), keepAlive: keepAwake(true, 60_000, false) },
  })

  async function look(): Promise<void> {
    try {
      const now = await web.call('state', {})
      closed = now.closed
      ca = now.ca
      engineCa = now.engineCa
      if (now.pair !== pair?.id) pair = { id: now.pair, ...await web.call('pair', {}) }
      if (unanswered) log('the web service answers again')
      unanswered = false
    } catch (err) {
      if (!unanswered) log(`the web service does not answer, no new connection goes through: ${err instanceof Error ? err.message : err}`)
      unanswered = true
    }
    if (over) return
    if (pair && !server) {
      try {
        server = await listen()
        log('ready')
        if (over) server.close()
      } catch (err) { log(`cannot listen: ${err instanceof Error ? err.message : err}`) }
    }
    if (!over) timer = setTimeout(look, o.everyMs ?? EVERY_MS)
  }
  void look()
  return { stop: () => { over = true; clearTimeout(timer); server?.close() }, server: () => server }
}

/** As PID 1: SIGTERM and SIGINT end it */
export function runAsProcess(): void {
  const gateway = runGateway({
    web: createGatewayClient({ path: gatewaySocketPath() }),
    login: createSocketForGateway({ path: forGatewaySocketPath() ?? FOR_GATEWAY_SOCKET }),
    // On the network it shares with Traefik alone, not on the sandboxes'
    host: async () => (await dns.promises.lookup(GATEWAY_NAME, { family: 4 })).address,
  })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { gateway.stop(); process.exit(0) })
}
