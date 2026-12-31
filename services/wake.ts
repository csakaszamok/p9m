import { shortHostTarget, allActiveGrants } from './appNames'
import { appsDomain, hostDomain } from './domains'
import fs from 'fs'
import http from 'node:http'
import https from 'node:https'
import { certsPresent } from './tlsConfig'
import { rawNameOf } from './naming'
import { certificatesAsked, strictNow } from './consoleTls'
import { ownCertificate } from './ownCertificate'
import { OWN_HEADER, ownRequest } from './appAccess/certificate'
import { holdOf } from './hold'
import { isFinishing } from './finishingCreates'
import { lockOf } from './lock'
import { listSandboxDirs, sandboxParent } from './sandboxPaths'
import { comingUp, executor, systemCaller } from './executor'
import type { WakeAnswer } from './executor/types'
import { recordWake } from './wakeTimes'
import { wakeFailed } from './metrics/counters'


/** Whether it is being started or created: its containers come up without another start. */
export async function wakeInProgress(name: string): Promise<boolean> {
  return isFinishing(name) || comingUp(await executor().call(systemCaller('wake'), 'sandbox.busy', { name }))
}

/**
 * Sandbox dir for a host the sandbox router would match (`<raw>-<x>.<APPS_DOMAIN>`,
 * same rule as the template's HostRegexp), longest raw name first. Other hosts
 * would never reach the sandbox after a wake, so they are not woken. appNames: false for the TCP and Docker names,
 * which granted app names (web addresses only) never reach.
 */
export function findSandboxDirByHost(host: string, opts: { appNames?: boolean } = {}): string | null {
  const h = host.replace(/:\d+$/, '').toLowerCase()
  const suffix = `.${appsDomain()}`
  if (!h.endsWith(suffix)) return null
  const label = h.slice(0, -suffix.length)
  if (!/^[a-z0-9-]+$/.test(label)) return null
  const matches = listSandboxDirs()
    .filter(e => rawNameOf(e.name) !== null)
    .filter(e => {
      const raw = rawNameOf(e.name)!
      return label.startsWith(`${raw}-`) && label.length > raw.length + 1
    })
    .filter(e => fs.existsSync(`${e.dir}/docker-compose.yml`))
    .map(e => e.name)
    .sort((a, b) => b.length - a.length)
  if (matches[0]) return matches[0]
  if (opts.appNames === false) return null
  // An app name the admin granted a sandbox (no prefix): its sandbox, if that one exists
  const short = shortHostTarget(h, allActiveGrants())
  return short && listSandboxDirs().some(e => e.name === short.sandbox && fs.existsSync(`${e.dir}/docker-compose.yml`)) ? short.sandbox : null
}

/**
 * A sandbox app's address under HOST_DOMAIN from before a separate APPS_DOMAIN (`<raw>-<x>.<HOST_DOMAIN>`): the
 * same address under the apps domain, where the sandbox answers now. Null for any other host.
 */
export function movedAppHost(host: string): string | null {
  const own = hostDomain()
  if (appsDomain() === own) return null
  const h = host.replace(/:\d+$/, '').toLowerCase()
  if (!h.endsWith(`.${own}`)) return null
  const moved = `${h.slice(0, -(own.length + 1))}.${appsDomain()}`
  return findSandboxDirByHost(moved) ? moved : null
}

// Every p9m waiting page has it (the limit page does not): a request answered by one did not reach the sandbox
const WAKE_PAGE_MARKER = 'data-p9m-waiting'

/**
 * Send one request through Traefik to the sandbox's own router so the Sablier
 * middleware opens a session; otherwise a sandbox woken by a single request would
 * stay up forever. Retries while Traefik still routes the host to our catch-all.
 */
/**
 * GET / on Traefik with a custom Host header (fetch() cannot override Host).
 * With HTTPS on, plain HTTP is redirected before any sandbox router (and its
 * Sablier middleware) sees the request, so go straight to 443 — SNI = host;
 * the certificate is not checked, the peer is our own Traefik on the internal net. In strict Traefik asks this request
 * for one too (services/ownCertificate.ts): it gets as far as the route, where OWN_HEADER counts.
 */
function getViaTraefik(hostHeader: string): Promise<{ status: number; body: string }> {
  return requestViaTraefik(hostHeader, 'GET', '/')
}

/** Any request to a sandbox address through our own Traefik (see getViaTraefik); the body is kept up to 64 KB. */
export async function requestViaTraefik(hostHeader: string, method: string, path: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  const base = new URL(process.env.TRAEFIK_INTERNAL_URL ?? 'http://traefik')
  // First: it can take its time, and OWN_HEADER counts for 30 s
  const strict = strictNow(), own = strict ? await ownCertificate() : {}
  const headers = { ...opts.headers, host: hostHeader, ...(certificatesAsked() ? { [OWN_HEADER]: ownRequest(hostHeader) } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(opts.body)) } : {}) }
  return new Promise((resolve, reject) => {
    const onResponse = (res: http.IncomingMessage) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => { if (body.length < 65_536) body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    }
    const req = strict || certsPresent()
      ? https.request({ ...own, method, hostname: base.hostname, port: 443, path, servername: hostHeader, rejectUnauthorized: false, headers, timeout: 10_000 }, onResponse)
      : http.request({ method, hostname: base.hostname, port: base.port || 80, path, headers, timeout: 10_000 }, onResponse)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(opts.body)
  })
}

/** Per sandbox: raised by a stop, so the session probes of its earlier starts give up (cancelSablierPrime) */
const primeGeneration = new Map<string, number>()
/** Above 0 while the whole server is being stopped (withoutAnyProbe): then no sandbox is probed */
let noProbes = 0
/** Per sandbox: the probe requests in flight, which a stop waits for */
const primeInFlight = new Map<string, Set<Promise<unknown>>>()
/** Sandboxes being stopped: a probe that begins meanwhile (a terminal's keep-alive, say) sends nothing */
const stopping = new Set<string>()

/**
 * Ends the sandbox's session probes (primeSablierSession) before it is stopped, and waits for a request of theirs
 * in flight: a probe request that reaches its router once it is stopped makes Sablier start it again.
 */
export async function cancelSablierPrime(name: string): Promise<void> {
  stopping.add(name)
  primeGeneration.set(name, (primeGeneration.get(name) ?? 0) + 1)
  await Promise.allSettled([...(primeInFlight.get(name) ?? [])])
}

/** The stop that called cancelSablierPrime is over (its containers stopped, or it failed): probes may run again. */
export function sablierStopDone(name: string): void { stopping.delete(name) }

/**
 * Per sandbox: the backup hold (its holdId) the web went quiet for (sandbox.holding, services/executorEvents.ts). Apart
 * from stopping: the end of a hold never lifts a stop's own pause, nor a newer hold's.
 */
const heldQuiet = new Map<string, string>()

/** No session probe for this hold from now on; one in flight is waited for */
export async function quietForHold(name: string, holdId: string): Promise<void> {
  heldQuiet.set(name, holdId)
  primeGeneration.set(name, (primeGeneration.get(name) ?? 0) + 1)
  await Promise.allSettled([...(primeInFlight.get(name) ?? [])])
}

/** That hold is over (holdId undefined: whatever hold, the sandbox is gone): probes may run again */
export function holdQuietEnded(name: string, holdId?: string): void {
  if (holdId === undefined || heldQuiet.get(name) === holdId) heldQuiet.delete(name)
}

/** The holds the web is quiet for, to set right against the executor's own at a resync */
export const quietHolds = (): Array<[string, string]> => [...heldQuiet]

/** A stop of every sandbox: as cancelSablierPrime for each, also for those that start meanwhile */
export async function withoutAnyProbe<T>(stop: () => Promise<T>): Promise<T> {
  noProbes++
  try {
    for (const name of primeInFlight.keys()) primeGeneration.set(name, (primeGeneration.get(name) ?? 0) + 1)
    await Promise.allSettled([...primeInFlight.values()].flatMap(s => [...s]))
    return await stop()
  } finally { noProbes-- }
}

/** Whether p9m is stopping the sandbox right now (between cancelSablierPrime and sablierStopDone, or with every other), or holds it quiet. */
export function sablierStopping(name: string): boolean { return noProbes > 0 || stopping.has(name) || heldQuiet.has(name) }

/** Opens (or renews) the sandbox's Sablier session; false if it could not within `attempts`, or it was stopped. */
export async function primeSablierSession(name: string, attempts = 30, delayMs = 1000): Promise<boolean> {
  const raw = rawNameOf(name) ?? name
  const host = `${raw}-p9m-wake.${appsDomain()}`
  const generation = primeGeneration.get(name) ?? 0
  // Held stopped (a backup, a restore), or locked and asleep: a request to a router Traefik has not dropped yet would start it
  const stopped = () => sablierStopping(name) || (primeGeneration.get(name) ?? 0) !== generation || holdOf(name) !== null || lockOf(name)?.asleep === true
  for (let i = 0; i < attempts; i++) {
    if (stopped()) return false
    const inFlight = primeInFlight.get(name) ?? new Set<Promise<unknown>>()
    primeInFlight.set(name, inFlight)
    const request = getViaTraefik(host)
    inFlight.add(request)
    try {
      // Through the sandbox router the request passes Sablier (session opened) and
      // then frps, which answers 404 for this made-up host — so only our own
      // catch-all page (router not picked up yet) or a Traefik error means retry.
      const { status, body } = await request
      if (!body.includes(WAKE_PAGE_MARKER) && status !== 502 && status !== 503 && (status < 300 || status >= 400)) return true
    } catch { /* traefik briefly unreachable: retry */ } finally {
      inFlight.delete(request)
      if (!inFlight.size) primeInFlight.delete(name)
    }
    if (i + 1 < attempts) await new Promise<void>(r => setTimeout(r, delayMs))
  }
  if (stopped()) return false
  // A single try is a keep-alive ping, repeated soon: one miss is not worth a line
  if (attempts > 1) console.error(`[wake] ${name}: could not open a Sablier session; it will not sleep until its next request`)
  return false
}

// From the start of a wake until its router is there: compose up from deep sleep, then socat healthy (up to 2 min)
const ROUTER_GRACE_MS = 180_000

type WakeResult = Omit<WakeAnswer, 'result' | 'wokenAt'> & { result: Exclude<WakeAnswer['result'], 'running'> | 'outdated' | 'no_route'; name?: string }

/**
 * Wakes the sandbox of a host, if it sleeps; the start runs in the background. onStart: told once whether the start
 * this call began succeeded (the containers run), for the audit log; never for a wake already under way. Its error is
 * ignored.
 */
export async function wakeByHost(host: string, opts: { onStart?: (ok: boolean, name: string, from: 'asleep' | 'deep_sleep') => void } = {}): Promise<WakeResult> {
  const name = findSandboxDirByHost(host)
  if (!name) return { result: 'not_found' }
  const caller = systemCaller('wake')
  const busy = await executor().call(caller, 'sandbox.busy', { name })
  if (busy?.removing) return { result: 'not_found' }
  // With HTTPS on, a sandbox whose router only listens on `web` can never be
  // reached (every HTTP request is redirected), so waking it would loop forever.
  if (certsPresent() && !fs.readFileSync(`${sandboxParent(name)}/${name}/docker-compose.yml`, 'utf8').includes('websecure')) {
    return { result: 'outdated', name }
  }
  // p9m's own Sablier session probe (primeSablierSession): it must never wake a sandbox someone has just put to sleep
  if (host.toLowerCase().startsWith(`${rawNameOf(name) ?? name}-p9m-wake.`)) {
    if (isFinishing(name) || comingUp(busy)) return { result: 'in_progress', name }
    const [live] = await executor().call(caller, 'sandboxes.list', { name })
    return live?.status === 'running' ? runningAnswer(name, busy?.wokenAt) : { result: 'in_progress', name }
  }
  // Made, and its router on its way: its create answers once it is there
  if (isFinishing(name)) return { result: 'in_progress', name, from: 'asleep' }
  const { result, wokenAt, ...more } = await executor().call(caller, 'sandbox.wake', { name })
  if (result === 'not_found') return { result }
  if (result === 'running') return runningAnswer(name, wokenAt)
  if (result === 'started') void afterWake(name, ok => opts.onStart?.(ok, name, more.from!), more.from!)
  return { result, name, ...more }
}

/** Once the start of a visit's wake has ended: the audit log is told, and its time kept. */
async function afterWake(name: string, tell: (ok: boolean) => void, from: 'asleep' | 'deep_sleep'): Promise<void> {
  const { ok, ms } = await executor().call(systemCaller('wake'), 'sandbox.wakeEnded', { name }).catch(err => {
    console.error(`[wake] ${name}: how its start ended is not known:`, err instanceof Error ? err.message : err)
    return { ok: false, ms: undefined }
  })
  try { tell(ok) } catch { /* the audit log never gets in the way of a wake */ }
  if (!ok) { wakeFailed(); return }
  // How long it took is kept for the console
  if (ms !== undefined) recordWake(name, from === 'asleep' ? 'sleep' : 'deep_sleep', ms)
  // Its session: the event worker opens it from its start's event (executorEvents.ts)
}

/** A running sandbox's address reached p9m: right after a wake (any path) Traefik may not have its router yet; later,
 * no router matches this address at all. */
function runningAnswer(name: string, woke: number | undefined): WakeResult {
  return { result: woke !== undefined && Date.now() - woke < ROUTER_GRACE_MS ? 'in_progress' : 'no_route', name }
}
