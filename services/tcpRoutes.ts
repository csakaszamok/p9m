import { appsDomain } from './domains'
import net from 'node:net'
import { publicTcpPorts, type TcpPort } from './tcpNames'
import { findSandboxDirByHost, wakeInProgress } from './wake'
import { executor, systemCaller } from './executor'
import { sandboxService } from './sandbox'
import type { Target } from './tcpGateway'
import { sandboxHasSsh } from './sandboxSsh'
import { rawNameOf } from './naming'
import { dockerAccessState } from './dockerAccess'
import { CLAUDE_CODE_SUBDOMAIN } from './claudeCodeName'
import { recordRefusedWake, recordWake, refusedStart, type WakeCause } from './audit/wakeEvent'
import { ANONYMOUS } from './audit/event'

// A sandbox that started less than this long ago may not have its inner containers up yet:
// a missing port then means "wait", not "no such address".
const STARTUP_GRACE_MS = 90_000
const PORTS_CACHE_MS = 1000

/** When "asleep, not woken" was last logged per sandbox: a client that reconnects in a loop logs once in a while. */
const asleepLogged = new Map<string, number>()
/** One wake per sandbox, however many connections ask for it at once. */
const waking = new Map<string, Promise<void>>()
/** The inner Docker's answer per sandbox, shared by connections arriving together. */
const portsCache = new Map<string, { at: number; ports: Promise<TcpPort[]> }>()

export function _resetTcpRoutes(): void { waking.clear(); portsCache.clear(); asleepLogged.clear() }

/** cause: the first connection's, for the audit log (one sandbox.wake per wake, however many connections asked). */
function wake(sandbox: string, cause: WakeCause): Promise<void> {
  let p = waking.get(sandbox)
  if (!p) {
    // startSandbox also opens the Sablier session, so it sleeps again without HTTP traffic
    // Another path is starting it (Start, a web request, the session watch): wait for its port, start nothing
    p = sandboxService.startSandbox(systemCaller('tcp'), sandbox, { unlessUnderWay: true })
      .then(r => { if (r === 'started') recordWake(sandbox, true, cause) }, async (err: unknown) => {
        // Refused before anything started (a limit, a hold, a delete): no wake; by a lock: what tried is worth knowing
        if ((err as { code?: unknown } | null)?.code === 'LOCKED') recordRefusedWake(sandbox, cause)
        else if (!refusedStart(err) && !(await executor().call(systemCaller('tcp'), 'sandbox.busy', { name: sandbox }))?.removing) recordWake(sandbox, false, cause)
        throw err
      })
      .finally(() => { waking.delete(sandbox) })
    waking.set(sandbox, p)
  }
  return p
}

function portsOf(sandbox: string): Promise<TcpPort[]> {
  const hit = portsCache.get(sandbox)
  if (hit && Date.now() - hit.at < PORTS_CACHE_MS) return hit.ports
  const ports = publicTcpPorts(sandbox)
  ports.catch(() => portsCache.delete(sandbox))
  portsCache.set(sandbox, { at: Date.now(), ports })
  return ports
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(r => {
  const t = setTimeout(r, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true })
})
const canConnect = (host: string, port: number) => new Promise<boolean>(resolve => {
  const s = net.connect(port, host)
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
  s.setTimeout(2000, () => { s.destroy(); resolve(false) })
})

/** The sandbox that this `<http-name>-tcp.<domain>` is of, whatever it has there; null: of none */
export function tcpSandboxOf(sni: string): string | null {
  const domain = appsDomain(), name = sni.toLowerCase(), suffix = `-tcp.${domain}`
  return name.endsWith(suffix) ? findSandboxDirByHost(`${name.slice(0, -suffix.length)}.${domain}`, { appNames: false }) : null
}

const ownName = (sni: string, what: string): string | null => {
  const sandbox = tcpSandboxOf(sni)
  return sandbox && sni.toLowerCase() === `${rawNameOf(sandbox) ?? sandbox}-${what}-tcp.${appsDomain()}` ? sandbox : null
}
/** The sandbox whose own sshd (port 22) this name is, `<raw>-shell-tcp.<domain>`; null for any other name. */
export const sshSandboxOf = (sni: string): string | null => ownName(sni, 'shell')
/** The sandbox whose dockerd this name is, `<raw>-docker-tcp.<domain>`: only with a client certificate (services/gateway) */
export const engineSandboxOf = (sni: string): string | null => ownName(sni, 'docker')

/**
 * `<http-name>-tcp.<domain>` → the sandbox container and published port. Wakes a sandbox
 * that is not running (once, however many connections ask; and opens its Sablier session,
 * so it sleeps again without HTTP traffic), then waits until the port answers, at most
 * `deadlineMs`, or until `signal` says the client has gone.
 */
export async function resolveTcpHost(sni: string, opts: { deadlineMs?: number; retryMs?: number; host?: string; signal?: AbortSignal; sshPort?: number; ip?: string | null } = {}): Promise<Target | null> {
  const domain = appsDomain()
  const name = sni.toLowerCase()
  const suffix = `-tcp.${domain}`
  const sandbox = tcpSandboxOf(sni)
  // Its Docker is not reached this way (resolveEngine), and wakes for nobody
  if (!sandbox || engineSandboxOf(sni)) return null
  // The sandbox container's own sshd, only on sandboxes created with SSH
  const shell = sshSandboxOf(sni) !== null
  if (shell && !sandboxHasSsh(sandbox)) return null

  const state = await executor().call(systemCaller('tcp'), 'sandbox.state', { name: sandbox })
  const running = state?.status === 'running'
  if (!running && !await wakeInProgress(sandbox)) {
    // The connection's address is what the gateway's socket says: Traefik passes the TLS through without the client's
    const ssh = shell || name === `${rawNameOf(sandbox) ?? sandbox}-${CLAUDE_CODE_SUBDOMAIN}${suffix}`
    try { await wake(sandbox, { by: ssh ? 'ssh' : 'tcp', channel: 'api', actor: ANONYMOUS, ip: opts.ip, address: name }) } catch (err) {
      // At the owner's limit (or a failed start): nothing to wait for
      console.log(`[tcp] ${sandbox} not woken: ${err instanceof Error ? err.message : err}`)
      return null
    }
  }
  const startedAt = running && state?.startedAt ? Date.parse(state.startedAt) : NaN
  // Only a sandbox that was already up (and settled) can say "no such port" at once
  const settled = running && !waking.has(sandbox) && !(Date.now() - startedAt < STARTUP_GRACE_MS)

  const deadline = Date.now() + (opts.deadlineMs ?? 60_000)
  const connectHost = opts.host ?? sandbox // its frps on traefik-net (an alias of the sandbox's name), frpc's tcp proxies
  while (Date.now() < deadline && !opts.signal?.aborted) {
    if (shell) {
      const port = opts.sshPort ?? 22
      if (await canConnect(connectHost, port)) return { host: connectHost, port }
      await sleep(opts.retryMs ?? 1000, opts.signal)
      continue
    }
    const ports = await portsOf(sandbox).catch(() => null)
    const port = ports?.find(p => p.host === name)?.port
    // e.g. a port published on 127.0.0.1 only: say so now instead of waiting out the deadline
    if (ports && port === undefined && settled) return null
    if (port !== undefined && await canConnect(connectHost, port)) return { host: connectHost, port }
    await sleep(opts.retryMs ?? 1000, opts.signal)
  }
  return null
}

/**
 * `<raw>-docker.<domain>` → the sandbox's dockerd (TLS passed through), waking the sandbox; null for an
 * unknown sandbox or one whose certificate does not carry the name yet (Enable first).
 */
export async function resolveDockerHost(sni: string, opts: DockerWait = {}): Promise<Target | null> {
  const domain = appsDomain()
  const name = sni.toLowerCase()
  const suffix = `-docker.${domain}`
  if (!name.endsWith(suffix)) return null
  const sandbox = findSandboxDirByHost(name, { appNames: false })
  // Exactly <raw>-docker: not a longer label that only starts with another sandbox's name
  if (!sandbox || `${rawNameOf(sandbox) ?? sandbox}${suffix}` !== name) return null
  return dockerAccessState(sandbox) === 'ready' ? resolveEngine(sandbox, opts) : null
}

interface DockerWait { signal?: AbortSignal; deadlineMs?: number; host?: string; port?: number }
/** A sandbox's dockerd once it answers, at most deadlineMs; null while the sandbox sleeps */
export async function resolveEngine(sandbox: string, opts: DockerWait = {}): Promise<Target | null> {
  const state = await executor().call(systemCaller('tcp'), 'sandbox.state', { name: sandbox })
  // A Docker connection does not wake a sleeping sandbox: Docker Desktop keeps every context connected and
  // reconnects at once, which woke the sandbox again each time it fell asleep. Wake it first (UI, API, an app).
  if (state?.status !== 'running' && !await wakeInProgress(sandbox)) {
    const last = asleepLogged.get(sandbox) ?? 0
    if (Date.now() - last > 10 * 60_000) {
      asleepLogged.set(sandbox, Date.now())
      console.log(`[tcp] ${sandbox} is asleep: a Docker connection does not wake it (wake it first)`)
    }
    return null
  }
  const host = opts.host ?? sandbox, port = opts.port ?? 2376
  const deadline = Date.now() + (opts.deadlineMs ?? 60_000)
  while (Date.now() < deadline && !opts.signal?.aborted) {
    if (await canConnect(host, port)) return { host, port }
    await sleep(1000, opts.signal)
  }
  return null
}
