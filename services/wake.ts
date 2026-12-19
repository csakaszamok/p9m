import { shortHostTarget, allActiveGrants } from './appNames'
import { appsDomain, hostDomain } from './domains'
import fs from 'fs'
import http from 'node:http'
import https from 'node:https'
import { certsPresent } from './tlsConfig'
import { listManagedContainers } from './docker'
import { composeUp, composeStart, startUnderWay } from './compose'
import { keepLastPrune, recreateIfSleepPruneChanged } from './sleepPrune'
import type { WakeRefusal } from './quota'
import { rawNameOf } from './naming'
import { isRemoving } from './removing'
import { holdOf, wakeAfterHold, type Hold } from './hold'
import { lockOf } from './lock'
import { listSandboxDirs, sandboxParent } from './sandboxPaths'
import { clearSleptByHand } from './sleptByHand'
import { claimStart, startFrom, startInProgress } from './startClaim'
import { envoyBeforeStart } from './egress/beforeStart'
import { timedWake } from './wakeTimes'


/** Whether a deep-sleep wake (compose up) of this sandbox is running right now. */
/** Sandboxes being created: their directory exists before their containers, which reads as deep sleep */
const creating = new Set<string>()
/** False if it was marked already (another create of the same name, which will fail): that one clears it */
export function markCreating(name: string): boolean { if (creating.has(name)) return false; creating.add(name); return true }
export function creatingDone(name: string): void { creating.delete(name) }
export function isCreating(name: string): boolean { return creating.has(name) }

export function wakeInProgress(name: string): boolean {
  return startInProgress(name) || creating.has(name)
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
 * the certificate is not checked, the peer is our own Traefik on the internal net.
 */
function getViaTraefik(hostHeader: string): Promise<{ status: number; body: string }> {
  return requestViaTraefik(hostHeader, 'GET', '/')
}

/** Any request to a sandbox address through our own Traefik (see getViaTraefik); the body is kept up to 64 KB. */
export function requestViaTraefik(hostHeader: string, method: string, path: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  const base = new URL(process.env.TRAEFIK_INTERNAL_URL ?? 'http://traefik')
  const headers = { ...opts.headers, host: hostHeader, ...(opts.body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(opts.body)) } : {}) }
  return new Promise((resolve, reject) => {
    const onResponse = (res: http.IncomingMessage) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => { if (body.length < 65_536) body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    }
    const req = certsPresent()
      ? https.request({ method, hostname: base.hostname, port: 443, path, servername: hostHeader, rejectUnauthorized: false, headers, timeout: 10_000 }, onResponse)
      : http.request({ method, hostname: base.hostname, port: base.port || 80, path, headers, timeout: 10_000 }, onResponse)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(opts.body)
  })
}

/** Per sandbox: raised by a stop, so the session probes of its earlier starts give up (cancelSablierPrime) */
const primeGeneration = new Map<string, number>()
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

/** Whether p9m is stopping the sandbox right now (between cancelSablierPrime and sablierStopDone). */
export function sablierStopping(name: string): boolean { return stopping.has(name) }

/** Opens (or renews) the sandbox's Sablier session; false if it could not within `attempts`, or it was stopped. */
export async function primeSablierSession(name: string, attempts = 30, delayMs = 1000): Promise<boolean> {
  const raw = rawNameOf(name) ?? name
  const host = `${raw}-p9m-wake.${appsDomain()}`
  const generation = primeGeneration.get(name) ?? 0
  // Held stopped (a backup, a restore), or locked and asleep: a request to a router Traefik has not dropped yet would start it
  const stopped = () => stopping.has(name) || (primeGeneration.get(name) ?? 0) !== generation || holdOf(name) !== null || lockOf(name)?.asleep === true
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

/** Rebuild a deep-sleeping sandbox in the background; at most one compose up per sandbox at a time. */
/** When a wake's compose up finished, per sandbox. */
const wokenAt = new Map<string, number>()
// From the start of a wake until its router is there: compose up from deep sleep, then socat healthy (up to 2 min)
const ROUTER_GRACE_MS = 180_000

/** A sandbox p9m just started (any path): for a minute its address may still reach us instead of its router. It is no
 * longer asleep by hand. */
export function markWoken(name: string): void { wokenAt.set(name, Date.now()); clearSleptByHand(name) }

type WakeResult = { result: 'not_found' | 'started' | 'in_progress' | 'outdated' | 'no_route' | 'limit' | 'held' | 'locked'; name?: string; from?: 'asleep' | 'deep_sleep'; refusal?: WakeRefusal; reason?: Hold['reason']; failed?: true }

/** A visit to a held sandbox: it waits, and the sandbox is woken once it is no longer held. Null when it is not held. */
function heldVisit(name: string): WakeResult | null {
  const hold = holdOf(name)
  if (!hold) return null
  wakeAfterHold(name)
  return { result: 'held', name, reason: hold.reason, ...(hold.failed ? { failed: true as const } : {}) }
}

/**
 * Wakes the sandbox of a host, if it sleeps; the start runs in the background. onStart: told once whether the start
 * this call began succeeded (the containers run), for the audit log; never for a wake already under way. Its error is
 * ignored.
 */
export async function wakeByHost(host: string, opts: { onStart?: (ok: boolean, name: string, from: 'asleep' | 'deep_sleep') => void } = {}): Promise<WakeResult> {
  const name = findSandboxDirByHost(host)
  if (!name || isRemoving(name)) return { result: 'not_found' }
  // With HTTPS on, a sandbox whose router only listens on `web` can never be
  // reached (every HTTP request is redirected), so waking it would loop forever.
  if (certsPresent() && !fs.readFileSync(`${sandboxParent(name)}/${name}/docker-compose.yml`, 'utf8').includes('websecure')) {
    return { result: 'outdated', name }
  }
  // p9m's own Sablier session probe (primeSablierSession)
  const probe = host.toLowerCase().startsWith(`${rawNameOf(name) ?? name}-p9m-wake.`)
  // Locked and asleep: before a hold, so that the visit has no one wake it after the backup. One that runs, or ran until
  // its backup, is as any other
  const lock = probe ? null : lockOf(name)
  if (lock && (lock.asleep || holdOf(name)?.wasRunning === false)) return { result: 'locked', name }
  const held = probe ? null : heldVisit(name)
  if (held) return held
  if (startInProgress(name)) return { result: 'in_progress', name, from: startFrom(name) }
  // Being created: the create starts it, a request meanwhile must not start it a second time
  if (creating.has(name)) return { result: 'in_progress', name, from: 'asleep' }
  // The probe must never wake a sandbox someone has just put to sleep
  if (probe) {
    const live = (await listManagedContainers()).find(c => c.name === name)
    return live?.status === 'running' ? runningAnswer(name) : { result: 'in_progress', name }
  }
  // Claimed before the first await: requests arriving together, and the other paths (Start, a TCP connection, the
  // session watch), see this start and wait for it. Let go on every answer that starts nothing
  const claim = claimStart(name)!
  let slot: { release: () => void } | null = null
  try {
    const live = (await listManagedContainers()).find(c => c.name === name)
    if (live?.status === 'running') { claim.release(); return runningAnswer(name) }
    // Asleep (its router exists only while it runs) or in deep sleep (no containers): p9m wakes it, within the limits
    const from = live ? 'asleep' as const : 'deep_sleep' as const
    claim.setFrom(from)
    const composePath = `${sandboxParent(name)}/${name}/docker-compose.yml`
    // Locked, and it does not run: it stays so. A settings change takes its container away for a moment: wait for that
    if (lockOf(name)) { claim.release(); return startUnderWay(composePath) ? { result: 'in_progress', name } : { result: 'locked', name } }
    const owner = live?.owner ?? /^\s*p9m\.owner:\s*["']?([^"'\s]+)["']?\s*$/m.exec(fs.readFileSync(composePath, 'utf8'))?.[1] ?? 'admin'
    const { reserveWake } = await import('./quota')
    const reserved = await reserveWake(owner, name, live ? live.status : 'deep_sleep')
    if (!reserved.ok) { claim.release(); return { result: 'limit', name, refusal: reserved.refusal } }
    const s = slot = reserved
    if (isRemoving(name)) { claim.release(); s.release(); return { result: 'not_found' } } // a delete since
    if (lockOf(name)) { claim.release(); s.release(); return { result: 'locked', name } } // locked since
    const heldSince = heldVisit(name)
    if (heldSince) { claim.release(); s.release(); return heldSince }
    markWoken(name)
    let told = false
    const tell = (ok: boolean): void => {
      if (told) return
      told = true
      try { opts.onStart?.(ok, name, from) } catch { /* the audit log never gets in the way of a wake */ }
    }
    // Asleep: the log still ends with the stop's prune line; keep it before the container runs again (or is made anew
    // for a SLEEP_PRUNE changed while it ran)
    // Its gateway's Envoy file as its rules say now, before any of its containers starts
    // How long it took is kept for the console (wakeTimes.ts)
    ;timedWake(name, live ? 'sleep' : 'deep_sleep', () => envoyBeforeStart(name).then(() => live ? keepLastPrune(name).then(() => recreateIfSleepPruneChanged(name, composePath)).then(() => composeStart(composePath)) : composeUp(composePath)))
      .then(async () => {
        tell(true)
        // Its containers run now and count as running: the reservation is not needed while the session opens
        s.release()
        markWoken(name)
        console.log(`[wake] ${name} woken from ${from === 'asleep' ? 'sleep' : 'deep sleep'} by a request`)
        await primeSablierSession(name)
      })
      .catch(err => { tell(false); console.error(`[wake] starting ${name} failed:`, err instanceof Error ? err.message : err) })
      .finally(() => { claim.release(); s.release() })
    return { result: 'started', name, from }
  } catch (err) {
    claim.release(); slot?.release()
    throw err
  }
}

/** A running sandbox's address reached p9m: right after a wake (any path) Traefik may not have its router yet; later,
 * no router matches this address at all. */
function runningAnswer(name: string): WakeResult {
  const woke = wokenAt.get(name)
  return { result: woke !== undefined && Date.now() - woke < ROUTER_GRACE_MS ? 'in_progress' : 'no_route', name }
}
