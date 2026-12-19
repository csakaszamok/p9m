import fs from 'fs'
import path from 'path'
import { listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { isAddress } from './addresses'
import { carefulRanges } from './decide'
import { GATEWAY_SERVICE, gatewayIpIn, sandboxAddressesIn } from './compose'
import { envoyConfig } from './envoyConfig'
import { clearEnvoyPlace, ENVOY_FILE } from './envoyFile'
import { egressNet as readNet } from './net'
import { policyOf } from './settings'
import { p9mVersion, REPO } from '../repoInfo'

export { ENVOY_FILE }

export interface EgressNetSetting { subnet: string; via: string; purgatorium: string; warnings: string[] }

/** egress-net from EGRESS_NET (net.ts); a bad one is a warning and empty values, never a throw. */
export function egressNet(env: NodeJS.ProcessEnv = process.env): EgressNetSetting {
  try {
    const n = readNet(env)
    return { subnet: n.cidr, via: n.bridge, purgatorium: n.purgatorium, warnings: [] }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    return { subnet: '', via: '', purgatorium: '', warnings: [`WARNING: ${why}: no sandbox gets an egress gateway, nothing the sandboxes send out is filtered. Set EGRESS_NET (or remove it) and restart.`] }
  }
}

export const firewallOn = (env: NodeJS.ProcessEnv = process.env) => (env.EGRESS_FIREWALL ?? '').trim().toLowerCase() !== 'off'

/**
 * The firewall this run: 'off' (EGRESS_FIREWALL=off, a bad EGRESS_NET, or the start found it cannot work here: an old
 * docker-compose.yml, an old engine); 'active' (Purgatorium answers the gateways on egress-net); 'pending': wanted but
 * not usable, while the start has no answer yet or because it could not get one (Docker did not answer about
 * Purgatorium's own container). Pending is never off: no sandbox is made without its gateway, none is moved off it.
 */
export type EgressStatus = 'off' | 'pending' | 'active'

// Purgatorium's address on egress-net, once startEgressServer found it there; whether the start found the firewall
// cannot work this run; whether the start has its answer (else a create waits for it)
let onEgressNet: string | null = null
let offThisRun = false
let offWhy: string | null = null
let settled = false
const waiting = new Set<() => void>()

/** Only for startEgressServer: its start begins, nothing is known yet (pending). */
export function egressStartBegins(): void {
  onEgressNet = null
  offThisRun = false
  offWhy = null
  settled = false
}

/**
 * Only for startEgressServer: its answer, an address it listens on, 'off' for this run, or 'pending' (no answer); why:
 * for 'off', the sentence egressOffWhy gives (offBecause).
 */
export function egressStartEnds(r: { address: string } | 'off' | 'pending', why?: string): void {
  onEgressNet = typeof r === 'object' ? r.address : null
  offThisRun = r === 'off'
  offWhy = r === 'off' ? why ?? null : null
  settled = true
  for (const wake of [...waiting]) wake()
}

/** For tests: active at this address, or off for this run (null). */
export function setEgressAddress(address: string | null): void {
  egressStartEnds(address === null ? 'off' : { address })
}

export function egressStatus(): EgressStatus {
  if (!firewallOn() || egressNet().warnings.length) return 'off'
  if (onEgressNet !== null) return 'active'
  return offThisRun ? 'off' : 'pending'
}

/** EGRESS_FIREWALL is not off, EGRESS_NET is good, and this container is on egress-net at its address. */
export function egressActive(): boolean {
  return egressStatus() === 'active'
}

/** The status once the start has its answer, waited for at most ms (a create in the start's window). */
export async function egressStatusSettled(ms = 40_000): Promise<EgressStatus> {
  if (settled || egressStatus() !== 'pending') return egressStatus()
  await new Promise<void>(resolve => {
    const wake = () => { clearTimeout(timer); waiting.delete(wake); resolve() }
    const timer = setTimeout(wake, ms)
    waiting.add(wake)
  })
  return egressStatus()
}

/** Why nothing is made or moved while the status is pending: the start has no answer yet, or got none. */
export function egressPendingWhy(): string {
  return settled
    ? "Purgatorium's egress firewall is not ready: at its start Docker did not answer about Purgatorium's own container (its log says why). No sandbox is made without its gateway: restart Purgatorium once Docker answers"
    : "Purgatorium's egress firewall is still starting: try again in a minute"
}

const unwarned = (w: string) => w.replace(/^WARNING: /, '')

/** Why the start found the firewall cannot work this run: one sentence each, for the admin (egressOffWhy). */
export const offBecause = {
  /** configWarnings.ts egressEngineWarning's text (imported there from here, so given by the caller) */
  oldEngine: (warning: string) => unwarned(warning),
  notOnEgressNet: () => {
    const v = p9mVersion()
    const url = v ? `https://github.com/${REPO}/releases/download/v${v}/docker-compose.yml` : "the docker-compose.yml of this release (on its GitHub release page)"
    return `Purgatorium is not on the egress-net network: its docker-compose.yml is older than this release. Download ${url} next to .env, then run docker compose up -d.`
  },
  wrongAddress: (address: string, wanted: string) => `Purgatorium is on the egress-net network at ${address}, not at ${wanted}, which EGRESS_NET gives it: use the docker-compose.yml of this release with EGRESS_NET as it is in .env, then run docker compose up -d.`,
  notAContainer: () => "Purgatorium does not run in a container Docker knows, so it cannot be on the egress-net network: run it with this release's docker-compose.yml (docker compose up -d).",
}

/**
 * Why the firewall is not active this run, one sentence an admin can act on (the Outgoing pages say it); null when it
 * is active.
 */
export function egressOffWhy(): string | null {
  if (!firewallOn()) return 'EGRESS_FIREWALL=off in .env: no sandbox gets an egress gateway. Remove it (or set it to on), then run docker compose up -d.'
  const n = egressNet()
  if (n.warnings.length) return unwarned(n.warnings[0])
  const status = egressStatus()
  if (status === 'active') return null
  if (status === 'pending') return egressPendingWhy()
  return offWhy ?? "The egress firewall is off for this run: Purgatorium's log says why at its start."
}

const plainIp = (v: unknown): v is string => typeof v === 'string' && !v.includes('/') && isAddress(v)

interface Parsed { key: string; egress: string | null; addresses: { gateway: string; socat: string } | null }
// Per sandbox directory, read again only when its compose file changed
const parsed = new Map<string, Parsed>()

function composeOf(dir: string): Parsed | null {
  let st: fs.Stats
  try { st = fs.statSync(path.join(dir, 'docker-compose.yml')) } catch { parsed.delete(dir); return null }
  const key = `${st.ino}:${st.size}:${st.mtimeMs}`
  const hit = parsed.get(dir)
  if (hit?.key === key) return hit
  const text = readSandboxFileIfAny(dir, 'docker-compose.yml')
  const p: Parsed = { key, egress: text === null ? null : gatewayIpIn(text), addresses: text === null ? null : sandboxAddressesIn(text) }
  parsed.set(dir, p)
  return p
}

/** Gateway address → the sandboxes whose compose file names it */
function scan(): Map<string, string[]> {
  const byIp = new Map<string, string[]>()
  const dirs = listSandboxDirs()
  const live = new Set(dirs.map(e => e.dir))
  for (const d of parsed.keys()) if (!live.has(d)) parsed.delete(d)
  for (const e of dirs) {
    const ip = composeOf(e.dir)?.egress
    if (ip) byIp.set(ip, [...(byIp.get(ip) ?? []), e.name])
  }
  return byIp
}

// Every connection asks: the directories are listed again at most once a second
const INDEX_MS = 1000
let index: { at: number; byIp: Map<string, string[]> } | null = null
const clashes = new Set<string>()

/** A compose file was written: read them again at the next question. */
export function forgetGateways(): void {
  index = null
}

/** The sandbox whose gateway has this address on egress-net; null for none, and for more than one (a log line). */
export function sandboxAt(ip: string): string | null {
  if (typeof ip !== 'string') return null
  const a = ip.startsWith('::ffff:') ? ip.slice(7) : ip
  if (!plainIp(a)) return null
  const now = Date.now()
  if (!index || now - index.at >= INDEX_MS || now < index.at) index = { at: now, byIp: scan() }
  const names = index.byIp.get(a) ?? []
  if (names.length === 1) return names[0]
  if (names.length > 1) {
    const key = `${a} ${[...names].sort().join(' ')}`
    if (!clashes.has(key)) {
      if (clashes.size >= 1000) clashes.clear()
      clashes.add(key)
      console.error(`[egress] ${a} is the gateway address of more than one sandbox (${[...names].sort().join(', ')}): everything from it is refused`)
    }
  }
  return null
}

/** The sandbox's gateway (.3) and socat (.4) on its own network, from its compose file; null when it has none. */
export function addressesOf(name: string): { gateway: string; socat: string } | null {
  const dir = sandboxDir(name)
  return dir ? composeOf(dir)?.addresses ?? null : null
}

/** The sandbox's gateway address on egress-net, from its compose file; null when it has no gateway. */
export function gatewayOf(name: string): string | null {
  const dir = sandboxDir(name)
  return dir ? composeOf(dir)?.egress ?? null : null
}

/** Every sandbox that has a gateway, and its address on egress-net, from the compose files */
export function gatewayAddresses(): Array<{ name: string; ip: string }> {
  return listSandboxDirs().flatMap(e => { const ip = composeOf(e.dir)?.egress; return ip ? [{ name: e.name, ip }] : [] })
}

/** The first address from <EGRESS_NET>.1.0 up that no compose file holds; the caller holds sandbox.ts's subnetLock. */
export function freeEgressIp(): string {
  const n = egressNet()
  if (n.warnings.length) throw new Error(n.warnings[0])
  const used = new Set(listSandboxDirs().map(e => composeOf(e.dir)?.egress).filter(Boolean))
  const two = n.via.split('.').slice(0, 2).join('.')
  for (let c = 1; c <= 255; c++) {
    for (let d = 0; d <= 255; d++) {
      if (c === 255 && d === 255) break
      const ip = `${two}.${c}.${d}`
      if (!used.has(ip)) return ip
    }
  }
  throw new Error('No free gateway address on egress-net')
}

/** Writes the sandbox's envoy.yaml from its mode; when that changed, restarts its gateway if it runs. */
export async function applyMode(name: string): Promise<void> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const n = egressNet()
  if (n.warnings.length) throw new Error(n.warnings[0])
  const p = policyOf(name)
  // In monitor mode what decide may still refuse by its address waits for the decision (carefulRanges, beside decide)
  const text = envoyConfig({ mode: p.mode, privateOpen: p.privateOpen, careful: carefulRanges(p) }, n.purgatorium)
  if (readSandboxFileIfAny(dir, ENVOY_FILE) === text) return
  // A directory Docker made at its place for a start without it: the rename cannot replace it
  clearEnvoyPlace(dir)
  // Envoy runs as a plain user: readable by all, nothing secret in it
  writeSandboxFileAtomic(dir, ENVOY_FILE, text, 0o644)
  const { restartIfRunning } = await import('../docker')
  await restartIfRunning(`${name}-${GATEWAY_SERVICE}`)
}
